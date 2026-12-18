// Standardized internal policy status system.
export const STATUS = {
  LEAD:                 'LEAD',
  APP_STARTED:          'APP_STARTED',
  APP_SUBMITTED:        'APP_SUBMITTED',
  PENDING_UW:           'PENDING_UW',
  REQUIREMENTS_NEEDED:  'REQUIREMENTS_NEEDED',
  APPROVED:             'APPROVED',
  ISSUED:               'ISSUED',
  ISSUED_NOT_PAID:      'ISSUED_NOT_PAID',
  PAID_IN_FORCE:        'PAID_IN_FORCE',
  DECLINED:             'DECLINED',
  WITHDRAWN:            'WITHDRAWN',
  CANCELED:             'CANCELED',
  NOT_TAKEN:            'NOT_TAKEN',
  // Not a business status: a carrier/CRM value we have no mapping for. Held for human review.
  UNMAPPED:             'UNMAPPED',
};

export const STATUS_LABEL = {
  LEAD: 'Lead',
  APP_STARTED: 'Application Started',
  APP_SUBMITTED: 'Application Submitted',
  PENDING_UW: 'Pending Underwriting',
  REQUIREMENTS_NEEDED: 'Additional Requirements Needed',
  APPROVED: 'Approved',
  ISSUED: 'Issued',
  ISSUED_NOT_PAID: 'Issued Not Paid',
  PAID_IN_FORCE: 'Paid / In Force',
  DECLINED: 'Declined',
  WITHDRAWN: 'Withdrawn',
  CANCELED: 'Canceled',
  NOT_TAKEN: 'Not Taken',
  UNMAPPED: 'Unmapped — needs review',
};

// Ordered pipeline position (used to tell whether the CRM is "behind" the carrier).
export const STATUS_RANK = {
  LEAD: 0, APP_STARTED: 1, APP_SUBMITTED: 2, PENDING_UW: 3, REQUIREMENTS_NEEDED: 3, APPROVED: 4,
  ISSUED: 5, ISSUED_NOT_PAID: 5, PAID_IN_FORCE: 6, DECLINED: 9, WITHDRAWN: 9, CANCELED: 9, NOT_TAKEN: 9, UNMAPPED: -1,
};

export const GROUPS = {
  pending:   ['APP_SUBMITTED', 'PENDING_UW', 'REQUIREMENTS_NEEDED', 'APPROVED'],
  submitted: ['APP_SUBMITTED', 'PENDING_UW', 'REQUIREMENTS_NEEDED', 'APPROVED', 'ISSUED', 'ISSUED_NOT_PAID', 'PAID_IN_FORCE', 'DECLINED', 'WITHDRAWN', 'NOT_TAKEN', 'CANCELED'],
  issued:    ['ISSUED', 'ISSUED_NOT_PAID', 'PAID_IN_FORCE'],
  unpaid:    ['ISSUED_NOT_PAID'],
  paid:      ['PAID_IN_FORCE'],
  closed_unsuccessful: ['DECLINED', 'WITHDRAWN', 'NOT_TAKEN', 'CANCELED'],
  pre_submission: ['LEAD', 'APP_STARTED'],
};

export const DECISION_LABEL = {
  declined: 'Declined',
  postponed: 'Postponed',
  rated: 'Approved — rated (other than applied for)',
  approved_as_applied: 'Approved as applied',
  withdrawn: 'Withdrawn',
  closed_incomplete: 'Closed as incomplete',
  not_taken: 'Not taken',
  canceled: 'Canceled / terminated',
};

export const REQUIREMENT_CATEGORY_LABEL = {
  aps: 'Attending Physician Statement (APS)',
  medical_records: 'Additional medical records',
  exam: 'Paramedical exam',
  labs: 'Labs / specimens',
  financial: 'Financial information',
  signature: 'Missing signature / form',
  initial_premium: 'Initial premium',
  amendment: 'Amendment / delivery requirement',
  phone_interview: 'Phone interview',
  other: 'Other',
};

export const isStatus = (s) => Object.prototype.hasOwnProperty.call(STATUS, s);
