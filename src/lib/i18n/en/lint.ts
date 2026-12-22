/** The anti-slop lint: the badge on the frame's name and the Quality
 *  section of the Inspector. */
export const lint = {
  badgeTitle: 'Anti-slop lint',
  clean: 'No lint issues',
  issueCount: { one: '{count} lint issue', other: '{count} lint issues' },
  scoreLabel: 'score {score}/100',
  groupQuality: 'Quality',
  /* the one line of the Inspector; the issues themselves are one click below */
  summary: { one: '{count} issue · shown in review', other: '{count} issues · shown in review' },
  summaryClean: 'no issues',
  summaryNone: 'not checked yet',
  noIssues: 'No lint issues — the design passes every check.',
  notLinted: 'Not linted yet — the check runs after each design change.',
  issueSeverityError: 'Error',
  issueSeverityWarning: 'Warning',
  pickIssueTitle: 'Select the element this issue is about',
  engineStatic: 'checked from HTML only (no rendered page)',
} as const
