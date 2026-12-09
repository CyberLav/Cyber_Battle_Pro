# Changelog

## 2.0.0
- **Connect to White Cell** in the Section panel. The HQ now connects to the White Cell, instead of the White Cell searching the network for HQs. Pick the White Cell found on the network or type its address, then the exercise code. The result shows at once: connected, wrong code, nothing listening, name not known, laptop not reachable.
- The White Cell is a small server on port 8450 (`white-cell.local:8450`). Its console shows the exercise code, its addresses and its certificate fingerprint, plus refused attempts. The subnet scan, **Scan network** and **Add HQ** are gone.
- The HQ pins the White Cell certificate on first connection. If it changes, the link stops until the IC compares the fingerprint and accepts it. The White Cell certificate no longer depends on the IP address.
- The HQ reconnects to the White Cell by itself after a network drop, a White Cell restart, or a pause and resume. **Disconnect** stops the link. Teams are tracked by HQ server ID, so a new IP overnight keeps the same team in the console.
- Shorter start: the HQ asks only for the team (and lists paused sessions). The White Cell asks nothing. The passphrase moves to the Section panel (**Protect with a passphrase**, **Change**, **Remove**) and to the White Cell console; the saved file is re encrypted at once.
- New options: `--wc ADDRESS` and `--wc-code CODE` connect an HQ to the White Cell at start.
- **Section net**: a chat for everyone on the HQ, under **Net** in the header and as a tab next to the session log. Precedence ROUTINE, PRIORITY or FLASH (FLASH gives sound, vibration and a banner), quick Roger, Wilco, Say again and Wait out, replies, acknowledgement of IC and 2IC messages, unread count. Any message becomes a log entry, finding, RFI or task in one tap. Saved with the session, never sent to the White Cell, in the PowerPoint only when ticked.
- Every SITREP and the AAR recorded by the IC or 2IC now go to the White Cell, with the incident milestones (declared, phase, severity, stand down) written by the HQ so the White Cell timeline is complete even after a late connection.
- White Cell **timeline**: one line per team with phase bands, severity changes, SITREPs (click to read), RFIs and RFCs with the time to answer, injects with the time to acknowledge, AAR and stand down. Zoom 1 h, 4 h or all.
- White Cell team cards show the last SITREP and when the next one is due, in red when it is overdue. SITREP and AAR sections, latest SITREP of each team open.
- **Command view** for the chain of command: `https://<White Cell>:8450/view` with its own code. Read only, never shows the exercise code. `--view-code` sets the code.
- Injects and answers from the White Cell reach everyone on the HQ: banner, sound and toast on every device. The IC or 2IC acknowledges an inject for the team (the HQ refuses an acknowledgement from anyone else); the others close the banner with Got it.
- FRAGO step removed from the app. Wilco removed from the quick answers of the section net.
- White Cell console: answered RFIs and decided RFCs fold into one line (click to open).
- Check marks in the step list only on Orders and Declare; repeatable steps show their count only.
- Breaking change: HQ and White Cell must both run 2.0. A 1.x White Cell is refused by a 2.0 HQ with a message asking to update. 1.9 saved sessions still resume.

## 1.9.0
- **Pause session** in the Section panel: everyone gets 30 seconds, the HQ saves the session and closes. Next start lists the saved sessions; resuming brings back the same team, incident, access code, log, evidence, orders, tasks and roles.
- Analysts reconnect by themselves after a pause, or rejoin without the code (rejoin record kept 72 hours).
- Optional passphrase at the start of a session: the saved file is encrypted with AES 256 GCM (scrypt key). Without it, the file is only compressed.
- Automatic checkpoint a few seconds after every change, and on Ctrl+C or window close, so a crash loses nothing the devices cannot push back.
- The H clock keeps running through a pause; the log records the pause and the resume.
- White Cell console saved and resumed too. Scheduled injects that came due during the pause are held for **Send now** or **Cancel**. **End exercise** deletes the White Cell file. An HQ that comes back on a new address is merged with its old entry.
- **End session** now also deletes the saved file. New options `--resume`, `--passphrase`, `--no-save`.
- Orders already written or acknowledged no longer show again as banners after a reload.
- Version number (v1.9.0) in the right corner of the footer of the app and the White Cell console.
- Winged helmet logo from cyberbattlepro.ca in the app header, White Cell console, projector view, browser tab icon, PowerPoint title slide and findings journal PDF. It follows the light and dark theme.

## 1.8.0
- Requests for the White Cell are addressed to **WC** instead of 1UP, in the team app and the console.
- Members rejoin after a reload or a reopened tab without typing the code again (kept 12 hours, erased on leave, end of session or refusal).
- Findings journal links findings to common MITRE ATT&CK techniques.
- Host board: hosts from the findings with status Compromised, Isolated, Cleaned, Restored; SITREP and PowerPoint include it.

## 1.7.0
- White Cell finds HQs by scanning its subnet as well as by local name; **Scan network** button.
- RFCs can be addressed to the White Cell, which approves, rejects or asks for more information.
- SITREPs no longer go to the White Cell.
- **WC · White Cell** badge on every team device while the White Cell is connected; connection logged for the IC.

## 1.6.0
- White Cell mode: one console for several teams, answers RFIs, sends timed injects, measures response times, CSV export.
- RFIs gain an *Addressed to* field.

## 1.5.0
- Analysts join with name and callsign only; roles are given by the IC.
- Stand down restricted to IC and 2IC, with its own record list.

## 1.4.0
- IC first screen, warning order wording, task board prefilled with the section, personal task notification and acknowledgement.
- AAR: members edit only Sustain and Improve. Footer link to cyberlav.io. Mobile header fix.

## 1.3.0
- Intel role, incident ID synced from the IC, Declare moved after Orders, section roster filled from the people on the net.
- Orders, warning order and back brief to PDF. AAR proposals from members.

## 1.2.0
- Team asked at every start, command rights for IC and 2IC enforced by the HQ, back brief to the company commander.
- Local time for planning fields, tasks per PICERL phase, collapsible findings, findings journal to PDF with embedded files.

## 1.1.0
- Single executable, pre flight network check with one click fix, Section panel, readable access codes, End session.

## 1.0.0
- Field HQ: team sync over the local network, QR join, memory only session, reseed after restart.
