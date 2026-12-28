# Private reporting and bug bounty plan

**Draft · No monitored intake published · Bounty unfunded and inactive**

There is no permission here to test anyone else's systems or access private data. Use only disposable local installations you control. Stop if any real credentials or personal information appear. No reward, safe harbor or response time is promised.

The [community lab](http://127.0.0.1:19748/community) is for synthetic exercises. Anyone with local service access can read the SQLite-backed log and its history. Never enter sensitive details there. A bounty candidate flag is an internal review label without funding or eligibility rights.

## If you find a possible issue today

Keep the details private. Record the build, affected component, expected behavior, observed impact, approximate time and minimum local steps using synthetic data. Preserve relevant logs privately and remove keys, session tokens, browser storage, identifying paths and customer records from any copy.

Use an independently verified private contact for the project owner if one is available. Otherwise retain the report offline until the owner establishes a secure intake route. Avoid posting sensitive details to public issues, community polls or grant forms.

## Proposed triage

| Priority | Example impact | First action for the owner |
| --- | --- | --- |
| Critical | Unauthorized signing, conflicting finalized history or supply violation | Pause affected operations, restrict access and preserve evidence |
| High | Persistent loss of service, incorrect authorization or exposed sensitive records | Assign an incident lead, isolate the affected feature and assess scope |
| Routine | Low-impact display or documentation error | Reproduce, assign a fix and add a regression check |

Track report ID, access list, receipt time, affected versions, owner, impact, remediation, independent retest and disclosure decision. Coordinate disclosure privately with the reporter and affected parties.

## Before opening a bounty

- Assign primary and backup responders. Test a confidential reporting channel, retention schedule and emergency escalation path.
- Approve written scope, authorized targets, excluded activities, duplicate handling, disclosure rules and legal review.
- Secure the budget and publish reward bands, caps, payment terms and eligibility only after approval.
- Run an intake drill through acknowledgment, triage, remediation, retest and closure. Obtain explicit launch authorization.
