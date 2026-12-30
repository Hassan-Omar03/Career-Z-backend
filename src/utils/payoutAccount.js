const AppError = require('./AppError');

// The bank account or mobile wallet a withdrawal is paid to. Checked here so the admin never has
// to guess from a free-text box: a bank account needs the bank, the account title and an IBAN or
// account number; a mobile wallet needs the provider and an 03XX number.
const BANKS = ['HBL', 'UBL', 'MCB', 'Allied Bank', 'Bank Alfalah', 'Meezan Bank', 'Bank Al Habib', 'Askari Bank', 'Faysal Bank', 'Habib Metro', 'Standard Chartered', 'National Bank', 'Bank of Punjab', 'JS Bank', 'Soneri Bank', 'Summit Bank', 'Dubai Islamic Bank', 'BankIslami', 'Al Baraka', 'Silkbank', 'Sindh Bank', 'First Women Bank', 'Other bank'];
const WALLETS = ['JazzCash', 'Easypaisa', 'SadaPay', 'NayaPay', 'Upaisa'];

// The bank's own four letters inside an IBAN, for the banks whose code is certain. A bank that is not
// listed here is checked by the IBAN checksum only.
const IBAN_BANK = { HBL: 'HABB', UBL: 'UNIL', MCB: 'MUCB', 'Allied Bank': 'ABPA', 'Bank Alfalah': 'ALFH', 'Meezan Bank': 'MEZN', 'Bank Al Habib': 'BAHL', 'Askari Bank': 'ASCM', 'Faysal Bank': 'FAYS', 'Standard Chartered': 'SCBL', 'National Bank': 'NBPA', 'Bank of Punjab': 'BPUN' };

// ISO 13616 checksum: a made-up or mistyped IBAN fails it.
function ibanValid(iban) {
  if (!/^PK\d{2}[A-Z]{4}[0-9A-Z]{16}$/.test(iban)) return false;
  const digits = (iban.slice(4) + iban.slice(0, 4)).replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let rest = 0;
  for (const d of digits) rest = (rest * 10 + Number(d)) % 97;
  return rest === 1;
}

// Numbers people type to get past a form: one digit repeated, or a straight run (1234567).
const dummyDigits = (s) => /^(.)\1+$/.test(s) || '01234567890123456789'.includes(s) || '98765432109876543210'.includes(s);

function normalize(input = {}) {
  const fail = (m) => { throw new AppError(m, 422); };
  const method = String(input.method || input.payoutMethod || '');
  const accountTitle = (typeof input.accountTitle === 'string' ? input.accountTitle : '').trim().replace(/\s+/g, ' ');
  if (accountTitle.length < 3 || accountTitle.length > 80) fail("Enter the account holder's name exactly as it appears on the account.");
  if (method === 'bank_transfer') {
    const bankName = String(input.bankName || '').trim();
    if (!BANKS.includes(bankName)) fail('Choose the bank.');
    const accountNumber = String(input.accountNumber || '').toUpperCase().replace(/[\s-]/g, '');
    if (!/^PK\d{2}[A-Z]{4}[0-9A-Z]{16}$/.test(accountNumber)) fail('Enter the full IBAN: PK and 22 more characters. It is in your bank app or on your cheque book.');
    if (!ibanValid(accountNumber) || dummyDigits(accountNumber.slice(8))) fail('This IBAN is not correct. Check every digit against your bank app or cheque book.');
    const code = accountNumber.slice(4, 8);
    const belongsTo = Object.keys(IBAN_BANK).find((b) => IBAN_BANK[b] === code);
    if (IBAN_BANK[bankName] ? code !== IBAN_BANK[bankName] : belongsTo) fail(belongsTo ? `This IBAN belongs to ${belongsTo}, not ${bankName}. Choose the right bank or correct the IBAN.` : `This IBAN is not a ${bankName} IBAN. Choose the right bank or correct the IBAN.`);
    return { method, bankName, accountTitle, accountNumber };
  }
  if (method === 'mobile_wallet') {
    const bankName = String(input.bankName || input.provider || '').trim();
    if (!WALLETS.includes(bankName)) fail('Choose the mobile wallet (JazzCash, Easypaisa, SadaPay, NayaPay or Upaisa).');
    const accountNumber = String(input.accountNumber || '').replace(/[\s-]/g, '').replace(/^\+92/, '0').replace(/^92(?=3)/, '0');
    if (!/^03\d{9}$/.test(accountNumber)) fail('Enter the wallet mobile number as 03XXXXXXXXX.');
    if (dummyDigits(accountNumber.slice(4))) fail('This does not look like a real wallet number. Enter the mobile number of the wallet.');
    return { method, bankName, accountTitle, accountNumber };
  }
  return fail('Choose Bank account or Mobile wallet.');
}

// Why an account that was saved before these checks needs correcting, or '' when it is fine.
function problemWith(account) {
  if (!account?.accountNumber) return '';
  try { normalize(account); return ''; } catch (e) { return e.message; }
}

const describe = (a) => `${a.accountTitle} — ${a.bankName} ${a.method === 'mobile_wallet' ? 'wallet' : 'account'} ${a.accountNumber}`;

module.exports = { normalize, problemWith, ibanValid, describe, BANKS, WALLETS };
