# ledger

## Code Review Rules

- "blocking": the change gives a wrong result for a valid input, loses or corrupts data, charges a wrong amount, or opens a security hole.
- "important": a defect that a reviewer asks to fix before the merge: an unhandled error path, a race, a broken contract of an exported function.
- Money is an integer count of cents everywhere. A float amount is a defect.
- Dates are UTC. A local-time date method in billing code is a defect.
- Name the file and the line of the defect, in the new version of the file.
- A style preference is not a finding.
