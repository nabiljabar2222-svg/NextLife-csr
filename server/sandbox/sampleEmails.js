// Demo only: made-up carrier status emails, run through the real email intake so the demo
// shows each outcome (recorded automatically, waiting for review, no update). Senders use
// example.com addresses and every subject is marked [Sample].
import { all, get } from '../db/index.js';
import { processEmail } from '../email/intake.js';

const pick = (sql, p = []) => get(`SELECT p.*, c.first_name, c.last_name, ca.name AS carrier FROM policies p JOIN clients c ON c.id = p.client_id
  JOIN carriers ca ON ca.id = p.carrier_id WHERE ${sql}
  AND c.last_name NOT IN ('Patterson','Brooks','Wells','Ortiz') ORDER BY p.id LIMIT 1`, p);
const num = (p) => p.policy_number || p.application_number;
const hoursAgo = (h) => new Date(Date.now() - h * 3_600_000).toISOString();

export async function loadSampleEmails() {
  const used = new Set();
  const take = (sql) => { const p = pick(`${sql} AND p.id NOT IN (${[...used].map(() => '?').join(',') || "''"})`, [...used]); if (p) used.add(p.id); return p; };
  const mails = [];
  const pending = take(`p.std_status = 'PENDING_UW' AND (p.policy_number IS NOT NULL OR p.application_number IS NOT NULL)`);
  if (pending) mails.push({ h: 2, from: `${pending.carrier} New Business (sample) <newbusiness@example.com>`, subject: `[Sample] ${pending.carrier}: case update for ${pending.first_name} ${pending.last_name}`,
    text: `Hello,\n\nGood news. The application for ${pending.first_name} ${pending.last_name}, application number ${num(pending)}, has been approved as applied.\n\nThe policy will be issued in the next few business days.\n\n${pending.carrier} New Business Team` });
  const req = take(`p.std_status = 'PENDING_UW' AND (p.policy_number IS NOT NULL OR p.application_number IS NOT NULL)`);
  if (req) mails.push({ h: 5, from: `${req.carrier} Underwriting (sample) <underwriting@example.com>`, subject: `[Sample] ${req.carrier} - outstanding requirement - ${num(req)}`,
    text: `Agent notice\n\nPolicy/Application #: ${num(req)}\nInsured: ${req.first_name} ${req.last_name}\n\nThe case is currently in underwriting. We need the signed HIPAA authorization form before underwriting can continue.\n\nPlease upload it through the agent portal.\n\n${req.carrier} Underwriting` });
  const inforce = take(`p.std_status = 'PAID_IN_FORCE' AND COALESCE(p.premium_status,'current') = 'current' AND p.policy_number IS NOT NULL`);
  if (inforce) mails.push({ h: 9, from: `${inforce.carrier} Policy Service (sample) <service@example.com>`, subject: `[Sample] ${inforce.carrier} premium notice - policy ${num(inforce)}`,
    text: `Policy number: ${num(inforce)}\n\nThe monthly bank draft for this policy was returned for non-sufficient funds. The premium is now past due.\n\nPlease contact the policy owner to update the payment method.\n\n${inforce.carrier} Policy Service` });
  const unpaid = take(`p.std_status = 'ISSUED_NOT_PAID' AND p.policy_number IS NOT NULL`);
  if (unpaid) mails.push({ h: 20, from: `${unpaid.carrier} (sample) <service@example.com>`, subject: `[Sample] ${unpaid.carrier}: policy ${num(unpaid)} placed in force`,
    text: `The initial premium has been received and policy ${num(unpaid)} for ${unpaid.first_name} ${unpaid.last_name} is now in force.\n\nThank you,\n${unpaid.carrier}` });
  const decl = take(`p.std_status IN ('PENDING_UW','REQUIREMENTS_NEEDED') AND (p.policy_number IS NOT NULL OR p.application_number IS NOT NULL)`);
  if (decl) mails.push({ h: 3, from: `${decl.carrier} Underwriting (sample) <underwriting@example.com>`, subject: `[Sample] ${decl.carrier} underwriting decision - ${num(decl)}`,
    text: `Re: application ${num(decl)} (${decl.first_name} ${decl.last_name})\n\nAfter review of the prescription history report, we are unable to offer coverage on this application.\n\nA letter with the details has been mailed to the applicant.\n\n${decl.carrier} Underwriting` });
  const byName = take(`p.std_status IN ('APP_SUBMITTED','PENDING_UW')`);
  if (byName) mails.push({ h: 7, from: `${byName.carrier} (sample) <newbusiness@example.com>`, subject: `[Sample] ${byName.carrier} - application update`,
    text: `Hi,\n\nFor your client ${byName.first_name} ${byName.last_name}: the application has been approved. Delivery requirements will follow.\n\n${byName.carrier}` });
  mails.push({ h: 30, from: 'Carrier Marketing (sample) <marketing@example.com>', subject: '[Sample] New final expense rates for 2027',
    text: 'Our updated final expense rate tables are now available in the agent portal. Join our webinar next week to learn more.' });

  let n = 0;
  for (const m of mails) {
    await processEmail({ messageId: `<sample-${n}-${m.subject.length}@example.com>`, from: m.from, subject: m.subject, date: hoursAgo(m.h), text: m.text }, { intake: 'sample', receivedAt: hoursAgo(m.h) });
    n++;
  }
  return { emails: n, byOutcome: Object.fromEntries(all('SELECT outcome, COUNT(*) n FROM carrier_emails GROUP BY outcome').map((r) => [r.outcome, r.n])) };
}
