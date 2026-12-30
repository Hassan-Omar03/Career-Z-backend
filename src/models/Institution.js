const mongoose = require('mongoose');

const institutionSchema = new mongoose.Schema(
  {
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    name: { type: String, required: true, trim: true },
    slug: { type: String, required: true, unique: true, lowercase: true },
    // Paid ad-free time for this institute's dashboards (ads.service).
    adFreeUntil: { type: Date, default: null },
    type: {
      type: String,
      enum: ['school', 'college', 'university', 'academy', 'madrasa', 'tuition_center', 'training_institute', 'online_institute'],
      required: true
    },
    country: { type: String, required: true }, // Country.code
    city: { type: String, default: '' },
    address: { type: String, default: '' },
    logo: { type: String, default: null },
    coverImage: { type: String, default: null },
    description: { type: String, default: '' },
    contactEmail: { type: String, default: '' },
    contactPhone: { type: String, default: '' },
    website: { type: String, default: '' },
    admissionRequirements: { type: String, default: '' },
    admissionDeadline: { type: Date, default: null },

    verificationStatus: {
      type: String,
      enum: ['pending', 'under_review', 'approved', 'rejected'],
      default: 'pending'
    },
    verificationDocuments: [{ type: String }],
    // Student IDs: PREFIX-YEAR-0001. The prefix defaults to the initials of the name.
    studentIdPrefix: { type: String, default: '', uppercase: true, trim: true, maxlength: 8 },
    studentIdSeq: { type: Number, default: 0 },

    staff: [
      {
        user: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        role: { type: String, default: 'staff' }, // routing key — must be an exact value like 'representative'/'teacher' for workspace access
        designation: { type: String, default: '' }, // free-text job title shown on the dashboard, e.g. "Senior Admissions Officer"
        department: { type: String, default: '' },
        permissions: [{ type: String }],
        addedAt: { type: Date, default: Date.now }
      }
    ],

    // Staff the owner suspended (client scope 6; master 5.6 "Login Permission"). They keep their role
    // and permissions here but are out of `staff`, so every staff check denies them until reinstated.
    suspendedStaff: [
      {
        user: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        role: { type: String, default: 'staff' },
        designation: { type: String, default: '' },
        department: { type: String, default: '' },
        permissions: [{ type: String }],
        addedAt: { type: Date, default: Date.now },
        suspendedAt: { type: Date, default: Date.now },
        reason: { type: String, default: '' }
      }
    ],
    // Roles the owner made (client scope 6: "apni marzi ke naye roles banana"). key = custom_<slug>.
    customRoles: [{ key: String, label: String, permissions: [{ type: String }], _id: false }],

    // Public profile extras (validated in utils/institutionProfile.js).
    // Master 8.4 (Institution Profile) and 15D.21 (School Language, School Uniform Information).
    vision: { type: String, default: '' },
    mission: { type: String, default: '' },
    history: { type: String, default: '' },
    principalMessage: { name: { type: String, default: '' }, title: { type: String, default: '' }, message: { type: String, default: '' }, photo: { type: String, default: '' } },
    gallery: [{ url: String, caption: String, _id: false }],
    schoolLanguage: { type: String, default: '' },
    uniform: { type: String, default: '' },
    accreditations: [{ body: String, reference: String, validUntil: Date, documentUrl: String, _id: false }],
    affiliations: [{ name: String, kind: { type: String, default: 'other' }, since: Number, _id: false }],
    socialLinks: { facebook: String, instagram: String, linkedin: String, x: String, youtube: String, tiktok: String, whatsapp: String },
    location: { lat: { type: Number, default: null }, lng: { type: Number, default: null } },

    status: { type: String, enum: ['active', 'suspended', 'disabled'], default: 'active' },
    // Hidden by a CareerZ admin (test or suspicious): off every public list and page, while its
    // own people keep using their dashboards.
    hiddenFromPublic: { type: Boolean, default: false },
    adminRemoval: { by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }, at: { type: Date, default: null }, reason: { type: String, default: '' }, previousStatus: { type: String, default: '' } },

    // Master spec Part 17E "Subscription System" — every institution starts on Free; paid tiers
    // are 30-day purchases via JazzCash (see subscription.controller.js), not true recurring
    // billing yet. A lapsed paid plan just falls back to Free-tier limits (see subscriptionGate.js).
    subscription: {
      plan: { type: String, enum: ['free', 'basic', 'professional', 'enterprise'], default: 'free' },
      status: { type: String, enum: ['active', 'expired'], default: 'active' },
      currentPeriodEnd: { type: Date, default: null },
      paddleTransactionId: { type: String, default: null }
    }
  },
  { timestamps: true }
);

module.exports = mongoose.model('Institution', institutionSchema);
