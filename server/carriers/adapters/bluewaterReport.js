// Bluewater Assurance (Demo) — no API. Staff download the weekly "pending
// business" report from the carrier and upload it here. Very limited fields:
// no decline reasons, no premium status, no issue/effective/delivery dates.
import { CarrierAdapter, CarrierAdapterError } from '../CarrierAdapter.js';
import { parseCsv, blankToUndef } from '../csv.js';

const REQUIRED_COLS = ['Policy #', 'Insured', 'Agent #', 'Plan', 'Submitted', 'Status', 'Status Date'];

export default class BluewaterReportAdapter extends CarrierAdapter {
  get capabilities() {
    return ['insured', 'writingAgentNumber', 'policyNumber', 'productName', 'submittedDate', 'statusRaw', 'requirements', 'actionRequired', 'annualPremium'];
  }
  get supportsPull() { return false; }
  get supportsUpload() { return true; }

  async parseUpload(buffer, filename) {
    this.assertPermitted();
    const rows = parseCsv(buffer.toString('utf8'));
    if (!rows.length) throw new CarrierAdapterError(`${filename}: report is empty`);
    const missing = REQUIRED_COLS.filter((c) => !(c in rows[0]));
    if (missing.length) throw new CarrierAdapterError(`${filename}: not a Bluewater pending report (missing columns: ${missing.join(', ')})`, { code: 'bad_format' });
    return rows.map((r) => {
      const [last, first] = (r['Insured'] || '').split(',').map((s) => s.trim());
      const reason = blankToUndef(r['Pending Reason']);
      return {
        policyNumber: blankToUndef(r['Policy #']),
        insured: { first, last },
        writingAgentNumber: r['Agent #'],
        productName: r['Plan'],
        annualPremium: r['Premium'] ? Number(String(r['Premium']).replace(/[$,]/g, '')) : undefined,
        submittedDate: blankToUndef(r['Submitted']),
        statusRaw: r['Status'],
        statusDate: blankToUndef(r['Status Date']),
        actionRequired: reason ?? null,
        // The report lists one free-text pending reason: kept verbatim as the carrier requirement.
        requirements: reason ? [{ code: null, description: reason, status: 'outstanding', responsible: 'unknown', orderedDate: null, receivedDate: null }] : [],
        requirementsAreOpenOnly: true,
        carrierUpdatedAt: blankToUndef(r['Status Date']),
        reportFile: filename,
      };
    });
  }
}
