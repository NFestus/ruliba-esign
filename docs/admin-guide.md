# Administrator guide

For the people who run Ruliba Clays eSign day to day: the IT office and the eSign owner. Installing and updating the server is in [deployment.md](deployment.md); this guide covers everything done from the web app.

Everything below is under **Settings** unless it says otherwise. Every change you make is written to the activity log with your name, the time and your IP address.

## 1. Your own sign-in

Administrators and auditors must use an authenticator app (Microsoft Authenticator, Google Authenticator or similar).

- At first sign-in you scan a QR code, type the 6-digit code, and are shown **10 recovery codes**. Print them or store them in the password manager. Each works once, if your phone is lost.
- If an administrator loses both phone and recovery codes, another administrator resets their two-step sign-in (People, the person, **Reset two-step sign-in (lost phone)**). Keep at least **two administrators** for this reason; the system will not let the last administrator remove their own access.

## 2. People

**Settings → People → Add user.** Enter full name, work email, job title, department and roles. The account is created **waiting for activation** and the person receives an email with an activation link (it works once, for 72 hours by default: `ACTIVATION_TOKEN_TTL_HOURS`). The link opens a page where they choose their own password (at least 12 characters; a short sentence works well); the account then becomes active and they sign in. Administrators and Auditors set up two-step sign-in at that first sign-in. No password is ever emailed.

- **The link expired or the email was lost:** People, the person, **Resend activation email**. Earlier links stop working.
- An account waiting for activation cannot be switched on by hand: only the person can activate it. If you disable it and enable it again, it goes back to waiting for activation.

| Role | Can |
|---|---|
| Sender | Upload documents, prepare and send them, use and save templates, see their own documents |
| Approver | Approve or return documents of their department, and see that department's sent documents |
| Signer | Sign documents from the dashboard (anyone can be sent a document; this role marks staff who sign often) |
| Auditor (read-only) | See all documents, the activity log, reports and certificates; change nothing |
| Administrator | Manage people, departments, document types, approval chains; see reports. **Administrators cannot open documents** unless they also have another role that allows it |

Give people only the roles they need. Someone can hold several.

- **Someone leaves Ruliba:** People, the person, **Disable account**. Their sessions end at once. Documents they sent stay, and their name stays in the records. Do not delete people.
- **Senders can add colleagues as signers.** On a document's Signers step (Internal → Add a new colleague), a Sender can create an account with the **Signer role only**; it waits for activation like any new account and appears in People. To limit which email domains senders may use, set `INTERNAL_EMAIL_DOMAINS` (e.g. `ruliba.com`) in the server settings.
- **Passwords cannot be reused:** a reset or change may not go back to any of the person's last 5 passwords.
- **Someone forgets their password:** they click **Forgot your password?** on the sign-in page and get an emailed link (works once, for 60 minutes: `PASSWORD_RESET_TTL_MINUTES`). Two-step sign-in still applies afterwards.
- **You need to reset someone's password** (for example, you suspect it is known to others): People, the person, **Reset password (emails a link)**. Their old password stops working at once, all their sessions end, and they get the link by email. No password passes through you.
- **Two-step sign-in:** people choose an **authenticator app** (recommended) or **text messages (SMS)**. It is always required for Administrators and Auditors. For anyone else, tick **Require two-step sign-in** on the person: they are signed out and must set it up at their next sign-in. People can also turn it on themselves (Settings → Your account). To change phone or method: **Reset two-step sign-in (lost phone)**, then they set it up again.
- **Automatic sign-out:** people are signed out after **30 minutes without activity** (`SESSION_IDLE_MINUTES`), with a warning two minutes before and a **Stay signed in** button, and in any case **12 hours after signing in** (`SESSION_MAX_HOURS`). Activity in any eSign tab of the same browser counts. Signing out in one tab signs out the others.
- **Security recommendation:** require two-step sign-in for Senders and Approvers too. A Sender's password alone can send a contract in Ruliba's name; the signing record says whether two-step sign-in was used.

## 3. Departments

**Settings → Departments.** The code (2 to 5 capital letters, e.g. `PRO`) appears in every reference number (`RCL/PRO/CON/2026/0001`). It cannot change once a reference number has used it; you can still rename the department and switch it off.

## 4. Document types

**Settings → Document types.** For each type:

| Setting | What it does |
|---|---|
| Code | Third part of the reference number, e.g. `CON` for supply contract |
| Needs approval before sending | Sends it through the approval chain (section 5) before signers are emailed |
| May be signed electronically | Switch **off** for documents Rwandan law does not allow to be signed electronically. Uploads of that type are refused with a message telling the sender to use paper |
| Keep signed copies for (years) | Retention period; drives the retention review (section 9). Leave empty until Ruliba's retention policy sets it |

**Documents that must stay on paper.** Law 18/2010 on electronic messages, signatures and transactions excludes, among others: wills, negotiable instruments (cheques, bills of exchange), **powers of attorney**, documents relating to **land and buildings** (immovable property and transfers of it), and authentic (notarised) deeds. Create a type for each of these that staff might try to send, with "May be signed electronically" switched off. "Power of attorney" is set up this way already. Have Ruliba's lawyer confirm the list.

## 5. Approval chains

**Settings → Approvals.**

1. **Currency for approval amounts:** set once (RWF). Senders enter the contract value in this currency.
2. **Chains.** Only supply contracts have a chain at the start. Every other type with "Needs approval before sending" switched on (Purchase order, Agreement, NDA) needs one: click **New approval chain**, name it, choose the document type (or "Every type that needs approval") and optionally a department. A yellow notice on this page lists any type that still has no chain; senders cannot send those. Each chain applies to a document type (and optionally one department). The most specific chain wins: type + department, then type for any department, then a chain for all types.
3. For each step, choose the post (e.g. Procurement Manager) and the **person holding it**. Steps run in order.
4. **Only above an amount:** fill this in for a step that applies only to larger contracts. The agreed chain for supply contracts is:

| Step | Post | Only above |
|---|---|---|
| 1 | Procurement Manager | |
| 2 | Finance Director | |
| 3 | Managing Director | the amount the board sets (enter it here) |

When someone changes post, edit the chain and pick the new person. Documents already waiting keep the approver they were sent to; to move one, the sender cancels it and sends again.

What approvers see: an email and a bell notification, then **Review** in their list. They read the document and choose **Approve** (with an optional comment) or **Return for changes** (with a reason, emailed to the sender). The reference number is given when the last approver approves; then the signers are emailed.

If a step has nobody assigned, senders see "No one is assigned as …" and cannot send. That is deliberate.

## 5a. Company stamps

**Settings → Stamps → Add a stamp.** Give it a name (e.g. "Ruliba Clays official stamp"), choose a scan or photo of the stamp on white paper (the white is made transparent), and tick the people who may apply it. Only those people see the stamp when a document has a Stamp box for them; nobody else can apply it, and outside signers can never use a Ruliba stamp (they upload their own company stamp instead).

- A copy of the stamp image goes with each stamped document, and the signing record names the stamp and its fingerprint. Changing or withdrawing a stamp later never changes documents already stamped.
- To change who may use a stamp: **Edit**. To stop it being used: **Withdraw** (**Use again** restores it). To change the picture, withdraw the old stamp and add a new one, so the record shows which picture was used when.
- Treat stamp access like the physical stamp: give it only to people who hold the real one today.

## 6. Digital seal and certificates

**Settings → Digital seal.** The first time a document completes, the system creates:

- **Ruliba Clays eSign Authority** (valid 10 years), which issues
- **Ruliba Clays Ltd - Document Seal** (valid 3 years), which seals every completed document and certificate of completion.

Private keys are encrypted with the master key and never leave the server. The page shows each certificate's fingerprint; write the authority's fingerprint into the IT records.

**Make Ruliba's computers trust the seal** (once per computer, or by group policy):

1. Download the authority certificate from this page.
2. Adobe Reader: Edit → Preferences → Signatures → Identities & Trusted Certificates → More → Trusted Certificates → Import. Choose the file, select it, **Edit Trust**, tick **Use this certificate as a trusted root**, OK.
3. Open any signed copy: the signature panel shows "Signed by Ruliba Clays Ltd - Document Seal", valid and trusted.

Outside Ruliba, the seal shows as valid but from an issuer that is not trusted. That is expected. Tell partners to use the public check page (section 8) or install the certificate.

**Trusted timestamp and long-term checking.** Every seal carries the time from an independent timestamp service (DigiCert by default), so the signing time does not depend on eSign's own clock. Adobe Reader shows "The signature includes an embedded timestamp" with DigiCert's name. Each signed file also contains the certificates and revocation lists needed to check the seal later, so it still checks after the seal certificate has expired; with the authority trusted, Adobe Reader shows "Signature is LTV enabled". The server must be able to reach the timestamp service: if it cannot, documents wait as "in progress" and the system tries again every five minutes. Documents sealed before 25 November 2026 have no timestamp.

When the seal certificate expires (after 3 years), a new one is made automatically by the next completed document. Documents sealed earlier keep their timestamp, so they still check as signed while the certificate was valid. When the authority itself expires (after 10 years), a new authority is made, and its certificate must be installed on Ruliba computers again. Put both dates in the IT calendar.

**Limit to be aware of:** this is Ruliba's own seal, not a certificate from a licensed Rwandan certification authority. It proves a file came from eSign unchanged; it does not make a signature "secure" in the Law 18/2010 sense. For that, use the national level below.

## 6a. National level (GovCA)

Documents at the national level are certified with Ruliba's **organisation certificate** from Rwanda's national certification authority (RISA's GovCA), using RISA's own signing software inside eSign. PDF readers show the certification, with RISA's trusted timestamp, without installing anything.

**Set it up** (Settings → Digital seal and GovCA, administrators):

1. **Signing software:** shows a tick when RISA's software works on the server. If it does not, tell the IT office (the server must reach `va.govca.rw`, RISA's timestamp service and GovCA's revocation lists).
2. **Organisation certificate:** **Add the organisation certificate**, choose the `.pfx`/`.p12` file from RISA and type its password. eSign asks GovCA to check it and refuses an individual, expired, withdrawn or non-GovCA certificate. The file is kept encrypted; **the password is not kept** (RISA's rule). To renew, use **Replace the certificate**: documents already stamped keep the old one.
3. **Switched on:** turn on the switch. Senders then see **Signature level** on the Send step and can choose **National level (GovCA)**. A document type can require it (Document types → minimum level); such documents cannot be sent while the national level is off.

**Stamping.** When everyone has signed a national-level document, it shows **Waiting for the national stamp** and every administrator gets an email. Open **To stamp** in the menu, tick the documents, type the certificate password and press **Stamp**. Each document is certified (the signed copy and its certificate of completion), marked completed, and everyone receives the signed copy. Until then nobody can download it. A wrong password stamps nothing and is recorded in the activity log.

**Before every GovCA stamp or signature** eSign first runs RISA's holder check (`authenticate`): the password must open the certificate and GovCA must confirm it is valid and not revoked at that moment. If GovCA cannot confirm the revocation status, eSign refuses and asks to try again in a few minutes.

**Expiry reminders.** Every morning eSign looks at the GovCA certificates: 30, 7 and 1 days before one expires (and once when it has), it emails the administrators about the organisation certificate, and each staff member about their own. Each reminder goes once. Ask RISA (pki@risa.gov.rw) for the renewal in time, then use **Replace the certificate** (or Settings → My signature for a personal one).

**Staff must sign with their GovCA certificate (switch).** Under Settings → Digital seal and GovCA, **Staff signatures**: when switched on, every staff signer must sign with their own GovCA certificate. They add their `.pfx` once (Settings → My signature) and type its password at **Finish signing**; eSign checks the password opens it and asks GovCA that it is not revoked or expired, and never keeps the password. Without a certificate they cannot finish, unless the sender or an administrator opens the document and presses **Let sign without a GovCA certificate** next to their name, with a reason (kept in the activity log as "Allowed to sign without a GovCA certificate"). Outside signers (suppliers, customers) sign as before with the emailed code. Switch it on only once staff have their certificates from RISA. The last signer's GovCA signature is added at once; earlier signers are asked once more when everyone has signed, because the password cannot be kept until then.

**Personal GovCA certificates (each person's choice, when the switch above is off).** Staff who hold their own (individual) GovCA certificate can add it under **Settings → My signature → My GovCA certificate** (file and password; GovCA checks it; the password is not kept). eSign accepts only the person's own certificate: its email must be their eSign email, or the name in it must match their name in eSign (word order and capitals do not matter). If someone's certificate is refused with "This certificate belongs to …" although it is theirs, correct their name under Users so it matches the certificate. Then, on any document, at the national level or not, they can choose the **GovCA certificate** tab in the signature box (next to Draw, Type, Upload), or **Finish signing** asks **How would you like to sign?**: their eSign signature, or **My GovCA certificate** with its password (checked with GovCA at that moment; the last signer's GovCA signature is added at once). Staff can also add their `.pfx` in that window the first time. Anyone who chooses the eSign signature signs exactly as before.

Because a digital signature must go on the finished file, the document then shows **Waiting for GovCA signatures** once everyone has signed (after the Ruliba seal, or after the national stamp). Each person who chose it gets an email, opens the document and presses **Add my GovCA signature** with their certificate password. When the last one has added theirs, the document completes and everyone receives the copy. If someone cannot (away, lost password), the sender or an administrator can press **Complete without it** next to their name: their drawn signature stays, and the activity log records it.

Ask RISA (pki@risa.gov.rw) for a **test** organisation certificate and a **test** individual certificate to try this before using real ones. RISA requires the system to be hosted in Rwanda.

## 7. Activity log

**Settings → Activity log** (administrators and auditors). Every sign-in, failed sign-in, setting change and step of every document, with time, person and IP address.

**Is the log intact?** → **Check the log now** re-computes the chain of fingerprints over every entry. It also runs every night at 02:15; if `AUDIT_ANCHOR_EMAIL` is set, that night's fingerprint is emailed to an independent mailbox (for example the Finance Director's). If anyone ever rewrites the database, the chain breaks, or the emailed fingerprints no longer match. A broken chain means: stop, keep the server as it is, and call the eSign owner.

## 8. Checking a document (anyone)

`https://esign.ruliba.com/check` is public, no sign-in. A supplier, bank, auditor or court uploads a PDF and learns whether it is exactly a copy signed through eSign, with the title, reference, signers and dates. The file is only fingerprinted, not stored. Staff find the same page under **Check a document** in the menu.

The page also checks every digital signature in the file on its own, as RISA's PKI guidelines require, and shows for each one: the signature is valid and the signed content unchanged; the certificate is trusted (Ruliba's seal, or a GovCA certificate registered in eSign); the certificate was valid when the signature was made; when it was signed (and by which timestamp service); and whether the file is locked. A red line warns when something other than validation data was added after the last signature. This works even for a PDF that is not in our records.

**Locked files.** The Ruliba seal, like GovCA signatures, is a locked, read-only field: Adobe Reader and other viewers cannot clear or remove it. Every sealed copy is also *certified*: no change at all is allowed afterwards, so any edit, comment or extra signature makes the seal show as broken in Adobe Reader and on this page. When a signer chose to add their personal GovCA signature, the copy allows further signatures only (a signature from a certificate nobody trusts is still shown as not trusted). eSign does not add "no printing / no editing" PDF settings: RISA calls them optional, any PDF tool can remove them, and staff need to print signed contracts; the certification above is the protection that cannot be removed.

**RISA's own check.** When the PDF carries a GovCA signature, or a signature eSign's records do not know, the page also asks RISA's software (`verify`) and shows **RISA GovCA check:** with RISA's verdict. A GovCA signature from anyone (a supplier, a ministry) then counts as trusted when RISA says so; a registered certificate RISA no longer trusts (revoked) no longer counts as trusted. A plain Ruliba seal needs no such call.

**Refused certificates.** When GovCA reports a certificate as revoked, expired or not issued by GovCA (when it is added, or at stamping or signing), eSign refuses it with a plain message and records **govca.certificate_refused** in the activity log.

A copy that has been printed and scanned, re-saved, or "printed to PDF" will not match: that is the point.

## 9. Reports and retention

**Reports** (menu; administrators and auditors):

- Documents sent, completed, still open, declined/cancelled/expired; typical time to complete; pages not printed. Choose the period at the top.
- By department, by document type, by month.
- **Signing speed**: how long each digital signature took (Ruliba seal, GovCA stamp, personal GovCA signatures): how many, typical, longest, and how many took over 1.5 seconds. RISA expects 0.3 to 1.5 seconds. If many are slower, tell the IT office: it usually means the timestamp service or the network is slow.
- **Export list (CSV)** opens in Excel. Each export is logged.

**Retention review** (bottom of Reports) lists completed documents older than the "keep for" period of their type. **Nothing is deleted automatically.** An administrator can **Delete files** with a reason (e.g. the retention decision reference): the PDFs are deleted for good; the record, fingerprints and activity log remain, so it is still on record that the document was signed. Never delete files of a document under dispute or legal hold.

**Delete unfinished documents** (bottom of Reports, administrators only) lists cancelled, declined and expired documents, and drafts nobody has changed for 30 days. **Delete** asks for a reason (e.g. "sent by mistake", "duplicate", "test document") and then removes the document and its files for good, from everyone's lists. It cannot be undone. The activity log keeps what it was (title, status, reference, sender, people, file fingerprints), who deleted it, when and why. An administrator who can open such a document also sees **Delete document** on it, and **Delete** in its ⋯ menu and in the bar that appears when documents are ticked on Documents (one reason covers all the ticked ones).

- Completed (signed) documents are never listed: they are deleted only through the retention review above.
- A document still being signed must be cancelled first (by its sender, **Cancel document**).
- Staff who only want a tidier list use **Archive** on a finished document; nothing is deleted (user guide 6b).

## 10. When something goes wrong

| Symptom | Check |
|---|---|
| Nobody receives emails | Worker running (`docker compose ps`), `EMAIL_TRANSPORT`, Resend API key valid and ruliba.com verified in Resend (Domains), Graph secret not expired (12-month expiry), SPF/DKIM/DMARC |
| One supplier gets no email | Their spam folder; then on the document, **Send link again** (the old link stops working) |
| "This code was already used" / code not arriving | Codes last 10 minutes; one new code per minute, 5 an hour. Ask them to use the newest email |
| Upload refused "contains active content" | The PDF has scripts or attachments. Ask for a clean PDF, or print to PDF |
| Word upload fails | Gotenberg container running |
| Document stuck "In progress" although everyone signed | The worker finishes it within 5 minutes; if not, check the worker log |
| Someone is locked out | 15 minutes after 5 wrong passwords; or reset their password |
| Audit chain broken | Stop. Do not restore or repair. Call the eSign owner |

## 11. Regular tasks

| When | Task |
|---|---|
| When staff join, move or leave | People, approval chains |
| Monthly | Look at the activity log for repeated failed sign-ins; look at Reports |
| Quarterly | Backup restore test (deployment guide section 7) and record it |
| Yearly | Graph client secret renewal; dependency and security update; review document types and retention with the lawyer |
