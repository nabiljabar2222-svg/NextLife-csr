// Pinecrest Life (Demo) — approved nightly CSV data feed (SFTP drop in production;
// a local directory here). Reads the newest file. Supplies only OPEN requirements,
// no first-premium status, no delivery date, no requirement responsibility.
import fs from 'node:fs';
import path from 'node:path';
import { CarrierAdapter, CarrierAdapterError } from '../CarrierAdapter.js';
import { parseCsv, blankToUndef } from '../csv.js';
import { loadStatusMap } from '../../normalization/normalizer.js';
import { ROOT } from '../../config.js';

export default class PinecrestFeedAdapter extends CarrierAdapter {
  get capabilities() {
    return ['insured', 'writingAgentNumber', 'policyNumber', 'applicationNumber', 'productName', 'submittedDate', 'statusRaw',
      'issueDate', 'effectiveDate', 'requirements', 'underwritingClass', 'decisionReason', 'cancellationReason', 'withdrawalReason',
      'faceAmount', 'annualPremium'];
  }

  feedDir() { return path.resolve(ROOT, this.settings.feed_dir || 'data/feeds/pinecrest'); }

  async fetchRecords() {
    this.assertPermitted();
    const dir = this.feedDir();
    if (!fs.existsSync(dir)) throw new CarrierAdapterError(`Feed directory not found: ${dir}`, { code: 'no_feed' });
    const files = fs.readdirSync(dir).filter((f) => /\.csv$/i.test(f)).sort();
    if (!files.length) throw new CarrierAdapterError('No feed file has been delivered yet', { code: 'no_feed' });
    const latest = files[files.length - 1];
    const rows = parseCsv(fs.readFileSync(path.join(dir, latest), 'utf8'));
    return rows.map((r) => this.toCanonical(r, latest));
  }

  toCanonical(r, file) {
    const codes = loadStatusMap('PCL').reasonCodes || {};
    // Reason text: the carrier's own text, or the carrier's published code table. Never inferred.
    const reason = blankToUndef(r.reason_text) ?? (r.reason_code ? codes[r.reason_code] ?? `Carrier reason code ${r.reason_code} (no description in code table)` : null);
    const status = r.status_code;
    const isCancel = status === 'C', isWithdraw = status === 'W' || status === 'IC';
    return {
      policyNumber: blankToUndef(r.policy_number),
      applicationNumber: r.app_number,
      insured: { first: r.insured_first, last: r.insured_last },
      writingAgentNumber: r.agent_writing_no,
      productName: r.plan_name,
      faceAmount: r.face ? Number(r.face) : undefined,
      annualPremium: r.annual_premium ? Number(r.annual_premium) : undefined,
      submittedDate: blankToUndef(r.app_date),
      statusRaw: status,
      statusDate: blankToUndef(r.status_date),
      issueDate: blankToUndef(r.issue_date) ?? null,
      effectiveDate: blankToUndef(r.effective_date) ?? null,
      underwritingClass: blankToUndef(r.uw_class) ?? null,
      decisionReason: !isCancel && !isWithdraw ? reason : null,
      cancellationReason: isCancel ? reason : null,
      withdrawalReason: isWithdraw ? reason : null,
      requirements: (r.open_requirements || '').split('|').filter(Boolean).map((x) => {
        const [code, ...desc] = x.split(':');
        return { code, description: desc.join(':').trim(), status: 'outstanding', responsible: 'unknown', orderedDate: null, receivedDate: null };
      }),
      requirementsAreOpenOnly: true,
      carrierUpdatedAt: blankToUndef(r.last_change),
      feedFile: file,
    };
  }

  async healthCheck() {
    const dir = this.feedDir();
    if (!fs.existsSync(dir)) return { ok: false, message: 'Feed directory missing' };
    const files = fs.readdirSync(dir).filter((f) => /\.csv$/i.test(f)).sort();
    return files.length ? { ok: true, message: `Latest feed file: ${files[files.length - 1]}` } : { ok: false, message: 'No feed files' };
  }
}
