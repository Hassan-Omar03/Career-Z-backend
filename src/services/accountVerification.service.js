const crypto = require('crypto');
const User = require('../models/User');
const RoleRequest = require('../models/RoleRequest');
const UserProfile = require('../models/UserProfile');
const VerificationDocument = require('../models/VerificationDocument');
const VerificationDocumentFile = require('../models/VerificationDocumentFile');
const VerificationHistory = require('../models/VerificationHistory');
const AdminAuditLog = require('../models/AdminAuditLog');
const AppError = require('../utils/AppError');
const { encrypt, decrypt } = require('../utils/encryption');
const cfg = require('../config/accountVerification');
const { normalize } = require('./accountGate.service');

const MAX_IMAGE_BYTES = Number(process.env.VERIFICATION_MAX_IMAGE_MB || 5) * 1024 * 1024;
const MAX_PDF_BYTES = Number(process.env.VERIFICATION_MAX_PDF_MB || 10) * 1024 * 1024;

// ---------- helpers ----------
async function notifyUser(userId, title, body) {
  const { notify } = require('./notification.service');
  const user = await User.findById(userId).select('email');
  await notify(userId, { title, body }, { email: true, toAddress: user?.email }).catch(() => {});
}
async function notifyAdmins(title, body) {
  await require('./notification.service').notifyAdmins({ title, body }).catch(() => {});
}
async function recordHistory({ user, role, request, admin = null, previousStatus, newStatus, remarks = '' }) {
  await VerificationHistory.create({ user, role, request, admin, previousStatus: previousStatus || '', newStatus, remarks });
}

// File type from its first bytes — the declared Content-Type/extension is never trusted.
function sniff(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buffer.length >= 5 && buffer.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  return null;
}

async function latestRequest(userId, role) {
  return RoleRequest.findOne({ user: userId, requestedRole: role }).sort({ createdAt: -1 });
}

// ---------- requirements / status ----------
async function activeDocuments(userId, role) {
  return VerificationDocument.find({ user: userId, role, active: true }).select('-__v').sort({ createdAt: -1 }).lean();
}

function evaluateDocuments(role, subtype, docs) {
  // Oldest first, so the first file stays first when more are added.
  const ofType = (t) => docs.filter((d) => d.documentType === t && !d.isAlternate).sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  const byType = new Map(cfg.documentRequirements(role, subtype).flatMap((g) => g.anyOf.flat()).map((t) => [t, ofType(t)[0]]).filter(([, d]) => d));
  const groups = cfg.documentRequirements(role, subtype).map((g) => {
    const types = g.anyOf.flat();
    // A person without a required document may send an alternative; the admin judges it.
    const alternates = docs.filter((d) => d.isAlternate && types.includes(d.documentType));
    const alternateType = types.find((t) => !cfg.IMAGE_ONLY.has(t) && t !== 'additional_document') || null;
    const satisfied = g.anyOf.some((set) => set.every((t) => byType.has(t))) || alternates.length > 0;
    return { label: g.label, mandatory: g.mandatory !== false, satisfied, alternates, alternateType, options: g.anyOf.map((set) => set.map((t) => ({ type: t, label: cfg.DOCUMENT_TYPES[t], imageOnly: cfg.IMAGE_ONLY.has(t), multiple: !cfg.SINGLE_FILE.has(t), uploaded: byType.get(t) || null, files: ofType(t) }))) };
  });
  return { groups, complete: groups.every((g) => !g.mandatory || g.satisfied) };
}

const PATTERNS = {
  cnic: [/^\d{5}-?\d{7}-?\d$/, 'Enter 13 digits, e.g. 35202-1234567-1.'],
  phone: [/^\+?[0-9][0-9\s-]{8,16}$/, 'Enter a valid phone number.'],
  email: [/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'Enter a valid email address.'],
  year: [/^(19[5-9]\d|20\d\d)$/, 'Enter a 4-digit year.'],
  url: [/^https?:\/\/\S+$/, 'Enter a full link starting with http(s)://']
};

function fieldValue(profile, field) {
  if (field.sensitive) return profile?.sensitive?.[field.key]?.encrypted ? '••••' : '';
  return profile?.fields?.[field.key] ?? '';
}

function evaluateProfile(role, subtype, profile) {
  // A field marked optionalWhen is not required when another answer makes it irrelevant, e.g. the address
  // of an online institute.
  const fields = cfg.profileFields(role, subtype).map((f) => (f.optionalWhen && f.optionalWhen.values.includes(String(profile?.fields?.[f.optionalWhen.key] ?? '')) ? { ...f, required: false } : f));
  const required = fields.filter((f) => f.required);
  const filled = (f) => (f.sensitive ? Boolean(profile?.sensitive?.[f.key]?.encrypted) : String(profile?.fields?.[f.key] ?? '').trim() !== '');
  const missing = required.filter((f) => !filled(f)).map((f) => ({ key: f.key, label: f.label }));
  const percent = required.length ? Math.round(((required.length - missing.length) / required.length) * 100) : 100;
  return { fields, missing, percent, complete: missing.length === 0 };
}

async function statusFor(user, gate) {
  const roles = await Promise.all(gate.roles.map(async (r) => {
    const [docs, profile] = await Promise.all([activeDocuments(user._id, r.role), UserProfile.findOne({ user: user._id, role: r.role }).lean()]);
    if(r.role==='student'&&profile){const academic=await require('../models/StudentProfile').findOne({user:user._id}).lean();const fallback={fullName:user.fullName,contactNumber:user.phone,profilePhoto:user.profilePhoto,dateOfBirth:academic?.dateOfBirth?new Date(academic.dateOfBirth).toISOString().slice(0,10):'',parentEmail:academic?.parentEmail,parentName:academic?.parentName,parentRelationship:academic?.parentRelationship,program:academic?.program,currentTerm:academic?.currentTerm,careerGoal:academic?.careerGoal,skills:academic?.skills?.join(', '),languages:academic?.languages?.join(', ')};profile.fields={...profile.fields};for(const [key,value] of Object.entries(fallback))if(!profile.fields[key]&&value)profile.fields[key]=value;}
    const documentState = evaluateDocuments(r.role, r.subtype, docs);
    const profileState = evaluateProfile(r.role, r.subtype, profile);
    return {
      ...r, label: cfg.ROLE_LABEL[r.role] || r.role, subtypes: cfg.SUBTYPES[r.role] || [],
      documents: documentState,
      profile: {
        saved: Boolean(profile?.lastSavedAt || profile?.completedAt || profile?.completed),
        percent: profileState.percent, complete: profileState.complete, missing: profileState.missing,
        fields: profileState.fields.map((f) => ({ ...f, value: fieldValue(profile, f), last4: f.sensitive ? profile?.sensitive?.[f.key]?.last4 || '' : undefined }))
      }
    };
  }));
  return { state: gate.state, role: gate.role || null, reason: gate.reason || '', exempt: Boolean(gate.exempt), accessibleRoles: gate.accessibleRoles, roles };
}

// ---------- documents ----------
async function uploadDocument({ user, role, documentType, buffer, originalName, add = false, alternateNote = '' }) {
  const request = await latestRequest(user._id, role);
  if (!request || !(user.roles || []).includes(role)) throw new AppError('Choose one of your own account types.', 403);
  const status = normalize(request.status);
  if (status === 'suspended') throw new AppError('This account type is suspended.', 403);
  if (!cfg.allowedDocumentTypes(role, request.subtype).has(documentType)) throw new AppError(`${cfg.DOCUMENT_TYPES[documentType] || documentType} is not a document this account type submits.`, 422);
  if (!buffer?.length) throw new AppError('The file is empty.', 422);
  const contentType = sniff(buffer);
  if (!contentType) throw new AppError('Upload a JPG, PNG or PDF file.', 422);
  if (cfg.IMAGE_ONLY.has(documentType) && contentType === 'application/pdf') throw new AppError(`${cfg.DOCUMENT_TYPES[documentType]} must be a JPG or PNG image.`, 422);
  const limit = contentType === 'application/pdf' ? MAX_PDF_BYTES : MAX_IMAGE_BYTES;
  if (buffer.length > limit) throw new AppError(`File too large — maximum ${Math.round(limit / 1048576)} MB.`, 413);
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');

  const same = await VerificationDocument.findOne({ user: user._id, role, documentType, active: true, sha256 });
  if (same) return { document: same, unchanged: true };
  const note = String(alternateNote || '').trim().slice(0, 500);
  const alternate = Boolean(note);
  if (alternate && cfg.IMAGE_ONLY.has(documentType)) throw new AppError('A photo or logo has no alternative. Upload a JPG or PNG image.', 422);
  if (alternate && note.length < 5) throw new AppError('Write what this document is and why you do not have the required one.', 422);
  // Adding keeps the files already there; otherwise the new file replaces the current one.
  const keep = alternate || (add && !cfg.SINGLE_FILE.has(documentType));
  if (keep && await VerificationDocument.countDocuments({ user: user._id, role, documentType, active: true }) >= cfg.MAX_FILES_PER_DOCUMENT) throw new AppError(`You can upload up to ${cfg.MAX_FILES_PER_DOCUMENT} files for one document.`, 422);
  const current = keep ? null : await VerificationDocument.findOne({ user: user._id, role, documentType, active: true, isAlternate: { $ne: true } }).sort({ createdAt: 1 });
  const reusedHere = await VerificationDocument.findOne({ user: user._id, role, sha256, active: true, documentType: { $ne: documentType } });
  if (reusedHere) throw new AppError(`This is the same file you uploaded as "${cfg.DOCUMENT_TYPES[reusedHere.documentType]}". Upload the correct document.`, 409);

  const file = await VerificationDocumentFile.create({ owner: user._id, data: buffer });
  const document = await VerificationDocument.create({ user: user._id, role, documentType, file: file._id, originalName: String(originalName || '').slice(0, 200), contentType, size: buffer.length, sha256, isAlternate: alternate, alternateNote: note });
  if (current) await VerificationDocument.updateOne({ _id: current._id }, { $set: { active: false, replacedAt: new Date() } });

  // Replacing an identity document on an approved account needs the admin to look again.
  if (current && status === 'approved') {
    const previous = request.status;
    request.status = 'pending_approval'; request.submittedAt = new Date();
    await request.save();
    await recordHistory({ user: user._id, role, request: request._id, previousStatus: previous, newStatus: 'pending_approval', remarks: `Re-verification: ${cfg.DOCUMENT_TYPES[documentType]} was replaced.` });
    await notifyAdmins(`Re-verification needed: ${cfg.ROLE_LABEL[role]}`, `${user.fullName} (${user.email}) replaced their ${cfg.DOCUMENT_TYPES[documentType]}.`);
  }
  return { document, unchanged: false };
}

// The owner removes one file. An approved account cannot remove what its approval rests on.
async function removeDocument(user, documentId) {
  const doc = require('mongoose').isValidObjectId(documentId) ? await VerificationDocument.findOne({ _id: documentId, user: user._id, active: true }) : null;
  if (!doc) throw new AppError('Document not found.', 404);
  const request = await latestRequest(user._id, doc.role);
  const status = normalize(request?.status);
  if (['pending_approval', 'under_review', 'suspended'].includes(status)) throw new AppError('Your documents are being reviewed. You can change them after the decision.', 409);
  if (status === 'approved') {
    const left = (await activeDocuments(user._id, doc.role)).filter((d) => String(d._id) !== String(doc._id));
    const required = cfg.documentRequirements(doc.role, request.subtype).some((g) => g.mandatory !== false && g.anyOf.flat().includes(doc.documentType));
    const lastOfType = !doc.isAlternate && required && !left.some((d) => d.documentType === doc.documentType && !d.isAlternate);
    if (lastOfType || !evaluateDocuments(doc.role, request.subtype, left).complete) throw new AppError('Your approved account needs this document. Upload its replacement instead.', 409);
  }
  doc.active = false; doc.replacedAt = new Date();
  await doc.save();
  return { removed: true };
}

async function readDocument(documentId, viewer) {
  const document = await VerificationDocument.findById(documentId);
  if (!document) throw new AppError('Document not found.', 404);
  const isOwner = document.user.toString() === viewer._id.toString();
  const isReviewer = (viewer.roles || []).some((r) => ['super_admin', 'admin', 'platform_staff'].includes(r));
  if (!isOwner && !isReviewer) throw new AppError('Document not found.', 404);
  if (isReviewer && (viewer.roles || []).includes('platform_staff') && !viewer.roles.some((r) => ['admin', 'super_admin'].includes(r))) {
    const StaffProfile = require('../models/StaffProfile');
    const staff = await StaffProfile.findOne({ user: viewer._id, active: true });
    if (!staff?.departments?.includes('verification')) throw new AppError('Document not found.', 404);
  }
  const file = await VerificationDocumentFile.findById(document.file);
  if (!file) throw new AppError('Document file is missing.', 410);
  return { document, data: file.data };
}

async function submitForVerification(user, role) {
  const request = await latestRequest(user._id, role);
  if (!request || !(user.roles || []).includes(role)) throw new AppError('Choose one of your own account types.', 403);
  const status = normalize(request.status);
  if (!['awaiting_documents', 'rejected', 'resubmission_required'].includes(status)) throw new AppError(status === 'approved' ? 'This account type is already approved.' : 'Your documents are already with the admin team.', 409);
  const docs = await activeDocuments(user._id, role);
  const evaluation = evaluateDocuments(role, request.subtype, docs);
  if (!evaluation.complete) throw new AppError(`Upload all mandatory documents first: ${evaluation.groups.filter((g) => g.mandatory && !g.satisfied).map((g) => g.label).join('; ')}.`, 422);
  if (status === 'resubmission_required' && request.resubmissionDocuments?.length) {
    const replaced = new Set(docs.filter((d) => d.verificationStatus === 'pending').map((d) => d.documentType));
    const sentAlternate = (t) => evaluation.groups.some((g) => g.options.flat().some((o) => o.type === t) && g.alternates.some((a) => a.verificationStatus === 'pending'));
    const still = request.resubmissionDocuments.filter((t) => !replaced.has(t) && !sentAlternate(t));
    if (still.length) throw new AppError(`Re-upload: ${still.map((t) => cfg.DOCUMENT_TYPES[t]).join(', ')}.`, 422);
  }
  const previous = request.status;
  request.status = 'pending_approval'; request.submittedAt = new Date();
  await request.save();
  await recordHistory({ user: user._id, role, request: request._id, previousStatus: previous, newStatus: 'pending_approval', remarks: status === 'awaiting_documents' ? 'Documents submitted.' : 'Documents resubmitted.' });
  await notifyAdmins('New account verification request received.', `${cfg.ROLE_LABEL[role]} account: ${user.fullName} (${user.email}).`);
  return request;
}

// ---------- profile ----------
// Creates the institute record from an approved institute account's completed profile, once. An institute
// the owner already registered is left as it is. The account's documents were approved by the admin before
// the profile could be completed, so the institute starts approved.
const GATE_TYPE_TO_INSTITUTION = { school: 'school', college: 'college', university: 'university', academy: 'academy', training_center: 'training_institute', online_institute: 'online_institute', other: 'academy' };
async function ensureInstitution(user, fields) {
  const Institution = require('../models/Institution');
  if (await Institution.exists({ owner: user._id })) return null;
  const name = String(fields.instituteName || '').trim();
  if (!name) return null;
  const countryName = String(fields.country || user.country || '').trim();
  const country = (await require('../models/Country').findOne({ name: new RegExp(`^${countryName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }).select('code').lean())?.code || countryName || 'PK';
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'institute';
  const slug = (await Institution.exists({ slug: base })) ? `${base}-${Date.now().toString(36)}` : base;
  return Institution.create({
    owner: user._id, name: name.slice(0, 200), slug, type: GATE_TYPE_TO_INSTITUTION[fields.instituteType] || 'school', country,
    city: String(fields.city || '').slice(0, 120), address: String(fields.address || '').slice(0, 500), description: String(fields.description || '').slice(0, 4000),
    contactEmail: String(fields.instituteEmail || '').slice(0, 200), contactPhone: String(fields.officialContactNumber || '').slice(0, 40), website: String(fields.website || '').slice(0, 300),
    verificationStatus: 'approved'
  });
}

async function saveProfile(user, role, input = {}, { complete = false } = {}) {
  const request = await latestRequest(user._id, role);
  if (!request || !(user.roles || []).includes(role)) throw new AppError('Choose one of your own account types.', 403);
  if (normalize(request.status) !== 'approved') throw new AppError('Your account must be approved before you complete the profile.', 403);
  let profile = await UserProfile.findOne({ user: user._id, role });
  if (!profile) profile = new UserProfile({ user: user._id, role, subtype: request.subtype });
  if(role==='student'){const academic=await require('../models/StudentProfile').findOne({user:user._id}).lean();input={...input,...require('./studentGuardianContact.service').normalize({...academic,...profile.fields,...input},user,{required:true})};}
  const fields = cfg.profileFields(role, request.subtype);
  const errors = {};
  const sensitiveChanged = [];
  for (const f of fields) {
    if (!(f.key in input)) continue;
    let value = typeof input[f.key] === 'string' ? input[f.key].trim() : input[f.key];
    if (value === null || value === undefined) value = '';
    value = String(value).slice(0,f.type==='image'?600000:f.type === 'textarea' ? 2000 : 200);
    if(f.type==='image'&&value&&!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(value)&&!/^https:\/\/[^\s]+$/.test(value)){errors[f.key]='Choose a valid image or HTTPS photo URL.';continue;}
    if (f.sensitive && value === '••••') continue; // masked placeholder — unchanged
    if (value) {
      if (f.pattern && PATTERNS[f.pattern] && !PATTERNS[f.pattern][0].test(value)) { errors[f.key] = PATTERNS[f.pattern][1]; continue; }
      if (f.type === 'select' && !f.options.includes(value)) { errors[f.key] = 'Choose one of the options.'; continue; }
      if (f.type === 'date') {
        const d = new Date(value);
        if (Number.isNaN(d.getTime()) || d > new Date() || d.getFullYear() < 1900) { errors[f.key] = 'Enter a valid date in the past.'; continue; }
      }
    }
    if (f.sensitive) {
      const digits = value.replace(/\D/g, '');
      const before = profile.sensitive?.[f.key]?.encrypted ? decrypt(profile.sensitive[f.key].encrypted) : '';
      if (before && digits !== before) sensitiveChanged.push(f.label);
      profile.sensitive = { ...(profile.sensitive || {}), [f.key]: digits ? { encrypted: encrypt(digits), last4: digits.slice(-4) } : undefined };
      profile.markModified('sensitive');
    } else {
      const before = profile.fields?.[f.key];
      if (['fatherName', 'dateOfBirth'].includes(f.key) && before && before !== value && profile.completed) sensitiveChanged.push(f.label);
      profile.fields = { ...(profile.fields || {}), [f.key]: value };
      profile.markModified('fields');
    }
  }
  if (Object.keys(errors).length) throw new AppError('Please fix the highlighted fields.', 422, { fields: errors });
  const evaluation = evaluateProfile(role, request.subtype, profile);
  profile.percent = evaluation.percent;
  const wasComplete = profile.completed;
  if (complete && !evaluation.complete) {
    if(role!=='student')await profile.save();
    throw new AppError('Some required fields are still missing.', 422, { missing: evaluation.missing });
  }
  // Completion is recalculated on every save: removing a required value makes it incomplete again.
  profile.completed = evaluation.complete && (complete || wasComplete);
  if (profile.completed && !wasComplete) profile.completedAt = new Date();
  profile.lastSavedAt = new Date();
  await profile.save();
  if(role==='student'){
    const fields=profile.fields;await require('./studentGuardianContact.service').sync(user,{parentEmail:fields.parentEmail,parentName:fields.parentName,parentRelationship:fields.parentRelationship});
    const academic={};for(const key of ['program','currentTerm','careerGoal','dateOfBirth'])if(fields[key]!==undefined)academic[key]=fields[key]||null;
    for(const key of ['skills','languages'])if(fields[key]!==undefined)academic[key]=String(fields[key]).split(',').map(v=>v.trim()).filter(Boolean);
    if(fields.parentContactNumber!==undefined)academic.guardianContact=fields.parentContactNumber;
    await require('../models/StudentProfile').updateOne({user:user._id},{$set:academic},{runValidators:true});
    if(fields.fullName)user.fullName=fields.fullName;if(fields.contactNumber!==undefined)user.phone=fields.contactNumber;if(fields.profilePhoto!==undefined)user.profilePhoto=fields.profilePhoto;await user.save();
  }
  if(role!=='student'){
    // The business name, phone and city given at the gate are the same ones the profile, settings and
    // store card read from the account, so they are copied there instead of being asked for again.
    const fields=profile.fields||{};const set={};
    const business=fields.companyName||fields.agencyName||fields.businessName||fields.organizationName;
    if(business)set.companyName=String(business).slice(0,200);
    const phone=fields.contactNumber||fields.officialContactNumber;if(phone)set.phone=String(phone).slice(0,40);
    if(fields.city)set.city=String(fields.city).slice(0,120);
    if(fields.country)set.country=String(fields.country).slice(0,120);
    if(Object.keys(set).length){
      const before=await User.findById(user._id).select('city country').lean();
      await User.updateOne({_id:user._id},{$set:set});
      // A public donor profile that still shows the old sign-up city follows the verified one (audit N-21);
      // a city the donor typed on purpose is left alone.
      if(set.city&&before?.city!==set.city)await require('../models/DonorPublicProfile').updateOne({user:user._id,city:before?.city||''},{$set:{city:set.city,...(set.country?{country:set.country}:{})}});
    }
    // An institute account whose documents the admin approved gets its institute record from the
    // completed profile, instead of being told "Register an institution first" on every tab (audit N-31).
    if(['institution_owner','academy_owner'].includes(role)&&profile.completed)await ensureInstitution(user,fields).catch((err)=>console.error('[institution] auto-create failed:',err.message));
  }
  if (profile.completed && !wasComplete) await notifyUser(user._id, 'Your profile is complete.', 'Your profile is complete. You can now access your dashboard.');
  // Changing verified identity details after approval sends the account back to the admin.
  if (sensitiveChanged.length) {
    const previous = request.status;
    request.status = 'pending_approval'; request.submittedAt = new Date();
    await request.save();
    await recordHistory({ user: user._id, role, request: request._id, previousStatus: previous, newStatus: 'pending_approval', remarks: `Re-verification: changed ${sensitiveChanged.join(', ')}.` });
    await notifyAdmins(`Re-verification needed: ${cfg.ROLE_LABEL[role]}`, `${user.fullName} changed ${sensitiveChanged.join(', ')}.`);
  }
  return { profile, evaluation, reverification: sensitiveChanged.length > 0 };
}

// ---------- admin decisions ----------
const ACTIONS = {
  under_review: { from: ['pending_approval'], to: 'under_review' },
  approve: { from: ['pending_approval', 'under_review'], to: 'approved' },
  reject: { from: ['pending_approval', 'under_review', 'resubmission_required'], to: 'rejected', reason: true },
  request_resubmission: { from: ['pending_approval', 'under_review'], to: 'resubmission_required', reason: true },
  suspend: { from: ['approved'], to: 'suspended', reason: true },
  reinstate: { from: ['suspended'], to: 'approved' }
};

async function decide({ requestId, admin, action, reason = '', documents = [], meta = {} }) {
  const rule = ACTIONS[action];
  if (!rule) throw new AppError('Unknown verification action.', 422);
  const request = await RoleRequest.findById(requestId);
  if (!request) throw new AppError('Verification request not found.', 404);
  if (String(request.user) === String(admin._id)) throw new AppError('You cannot review your own account.', 403);
  const current = normalize(request.status);
  if (!rule.from.includes(current)) throw new AppError(`Cannot ${action.replace('_', ' ')} an account that is ${current.replace('_', ' ')}.`, 409);
  const cleanReason = String(reason || '').trim().slice(0, 1000);
  if (rule.reason && !cleanReason) throw new AppError('Give a reason for the user.', 422);
  const role = request.requestedRole;
  let resubmit = [];
  if (action === 'request_resubmission') {
    const allowed = cfg.allowedDocumentTypes(role, request.subtype);
    resubmit = [...new Set((documents || []).map(String))].filter((t) => allowed.has(t));
    if (!resubmit.length) throw new AppError('Choose which documents must be re-uploaded.', 422);
  }

  const previous = request.status;
  Object.assign(request, { status: rule.to, reviewedBy: admin._id, reviewedAt: new Date(), reviewNotes: cleanReason, resubmissionDocuments: resubmit });
  if (rule.to === 'approved') { request.approvedAt = new Date(); request.approvedBy = admin._id; }
  await request.save();

  const user = await User.findById(request.user);
  if (rule.to === 'approved' && user && !user.roles.includes(role)) { user.roles = [...user.roles, role]; await user.save(); }
  const now = new Date();
  if (action === 'approve') await VerificationDocument.updateMany({ user: request.user, role, active: true }, { $set: { verificationStatus: 'approved', verifiedBy: admin._id, verifiedAt: now, rejectionReason: '' } });
  if (action === 'reject') await VerificationDocument.updateMany({ user: request.user, role, active: true }, { $set: { verificationStatus: 'rejected', verifiedBy: admin._id, verifiedAt: now, rejectionReason: cleanReason } });
  if (action === 'request_resubmission') await VerificationDocument.updateMany({ user: request.user, role, active: true, documentType: { $in: resubmit } }, { $set: { verificationStatus: 'rejected', verifiedBy: admin._id, verifiedAt: now, rejectionReason: cleanReason } });

  await recordHistory({ user: request.user, role, request: request._id, admin: admin._id, previousStatus: previous, newStatus: rule.to, remarks: cleanReason });
  await AdminAuditLog.create({ actor: admin._id, action: `verification.${action}`, method: meta.method || 'POST', path: meta.path || '/api/admin/verifications', targetType: 'RoleRequest', targetId: String(request._id), statusCode: 200, ip: meta.ip || '', metadata: { role, user: String(request.user), from: previous, to: rule.to } }).catch(() => {});

  const label = cfg.ROLE_LABEL[role] || role;
  const messages = {
    approved: ['Your account has been approved.', `Your ${label} account has been approved. Please complete your profile to access your dashboard.`],
    rejected: ['Your account verification was rejected.', `Your ${label} account verification was rejected. Please review the reason and resubmit the required documents.\n\nReason: ${cleanReason}`],
    resubmission_required: ['Please re-upload some documents.', `The admin team needs new copies of: ${resubmit.map((t) => cfg.DOCUMENT_TYPES[t]).join(', ')}.\n\nReason: ${cleanReason}`],
    suspended: ['Your account has been suspended.', `Your ${label} account was suspended.\n\nReason: ${cleanReason}`],
    under_review: ['Your documents are being reviewed.', `Your ${label} documents are currently being reviewed by our administration team.`]
  };
  const [title, body] = action === 'reinstate' ? ['Your account has been reinstated.', `Your ${label} account is active again.`] : messages[rule.to];
  await notifyUser(request.user, title, body);
  // The agreement for this kind of account goes out with the approval.
  if (rule.to === 'approved' && await require('./billing.service').isEnabled()) await require('./agreements.service').dispatch({ userId: request.user }).catch((e) => console.error('[AGREEMENTS]', e.message));
  require('../realtime/socket').emitToUser?.(request.user, 'dashboard:update', { reason: 'verification', status: rule.to });
  return request;
}

module.exports = { uploadDocument, removeDocument, readDocument, submitForVerification, saveProfile, decide, statusFor, evaluateDocuments, evaluateProfile, activeDocuments, sniff, ACTIONS, MAX_IMAGE_BYTES, MAX_PDF_BYTES, ensureInstitution };
