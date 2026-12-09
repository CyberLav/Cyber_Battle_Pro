# Quick start

## IC

1. Connect the laptop to the section network.
2. Double click **CBP-HQ.exe**.
   - The black window asks for the team for this session. Type it (e.g. `CPT 1`) and press Enter. Nothing else starts until you do. It is asked at every start.
   - If Windows SmartScreen appears: *More info*, then *Run anyway*.
   - If Windows asks about network access: *Allow*.
3. The app opens in your browser. If it does not, open **http://localhost:8443** yourself. Enter your name and callsign (the HQ laptop is always the IC).
4. The **Section** panel opens: QR code, address, access code, who is on the net.
   - If it says *Analysts may not be able to connect*, click **Fix it** and approve the administrator prompt.
   - If there is a White Cell: **Connect to White Cell**, pick it or type its address, then the exercise code.
   - Optional: **Protect with a passphrase** encrypts the saved session. Skip it on a closed training network.
5. Optional: in the Section panel, click **Make 2IC** or **Make Intel** next to a member. Only the IC laptop and the 2IC can issue orders, deliver the back brief, declare, change the incident ID or phase, or reclassify severity. The Section list on the Declare page fills in automatically as people join.
6. Brief the section: show the panel (or *Projector view*), or click an address to copy a join link for Signal or Teams.
7. Run the incident.
8. End of the day: **Pause session** in the Section panel. Everyone gets 30 seconds, then the HQ saves the session and closes.
9. Next morning: double click **CBP-HQ.exe**, type the number of the saved session (and its passphrase if you set one). Same address, code and log; analysts reconnect by themselves.
10. End of the exercise: export the PowerPoint, then **End session**. Everyone gets 60 seconds to send or export, then the HQ closes and the saved session is deleted.

Keep the black HQ window open while the exercise runs. If it closes by accident, start it again and pick the session: it is checkpointed a few seconds after every change.

## Analyst

- **Phone:** scan the QR code.
- **Computer:** type the address shown by the IC, e.g. `cpt1.local:8443` (or the IP).
- Accept the certificate warning after checking the first characters match the IC's screen.
- Check the team label, enter the access code (e.g. `RAVEN-4721`), your name and callsign.
- Record findings in the Findings journal and link MITRE ATT&CK techniques; entries collapse to one line, click to expand.
- Acknowledge new tasks from the red banner, and update host status on the Host board.
- **Net** in the header opens the section net: a chat for everyone on this HQ. Choose ROUTINE, PRIORITY or FLASH, use Roger, Wilco, Say again or Wait out in one tap, and acknowledge messages from the IC or 2IC. Tap a message to reply to it or turn it into a log entry, finding, RFI or task (task: IC and 2IC only).
- If the page reloads, you rejoin by yourself without the code.
- If the IC pauses the exercise, an orange bar says so. Leave the page open or come back to the same address tomorrow: you rejoin without the code.
- When the red bar says the HQ is closing, use **Send to IC** or export what you need.

## Several teams on one network

Each IC runs CBP-HQ with its own team label. Addresses become `cpt1.local`, `cpt2.local` and so on, each with its own code. If two HQs pick the same name, the second becomes `name-2.local` automatically.

## Orders to PDF

Warning order, back brief and orders each have **Download PDF**: a formatted order document with numbered paragraphs, ready to print or send.

## After action review

The IC and 2IC write the AAR. Members can only fill in Sustain and Improve and submit them as proposals; the IC sees who proposed what in the list at the bottom of the page.

## Findings journal to PDF

On the Findings journal step, **Download journal (PDF)** produces one PDF with every finding, screenshots embedded at full resolution, and all attached files embedded at full size (see the attachments panel of your PDF reader).

## White Cell (exercises)

The White Cell (WC) plays the higher HQ and everyone the teams do not have. It sees what a higher HQ would: each team's status and milestones (declared, phase, severity, stand down), every SITREP, the AAR recorded by the IC or 2IC, and the RFIs and RFCs they address to WC. It does not see findings, logs, orders, tasks or the section net.

**White Cell laptop**
1. Connect it to the network the HQ laptops use. Double click **CBP-HQ.exe** and type `WC` when it asks for the team.
2. The White Cell console opens in the browser. The top card shows the exercise code (generated, or set with `--wc-code`), the White Cell addresses (for example `white-cell.local:8450` and `192.168.1.50:8450`) and the certificate fingerprint. Give the code and an address to every IC.
3. If Windows asks about network access, choose *Allow*: the HQs connect to this laptop on TCP 8450. Nothing else to do here, teams appear as their IC connects.
4. To stop for the night, close the black window: the console is saved. Next start, pick the White Cell session from the list. Injects that came due during the pause wait for **Send now** or **Cancel**. **End exercise** deletes the saved White Cell session.
5. From the console: answer RFIs, approve or reject RFCs (with a comment, or ask for more information), send injects to one team or all (now or at a set time), and follow response times. **Export log (CSV)** keeps a record for the hot wash.

**Chain of command:** open the command view address shown on the White Cell console, type its code. Read only: timeline, teams, SITREPs, AARs, requests and injects.

**Each IC**
- Open the Section panel and press **Connect to White Cell**. Pick the White Cell found on the network, or type the address shown on its screen, then the exercise code, and press **Connect**. The answer is immediate: connected, wrong code, or why the White Cell cannot be reached.
- The HQ reconnects by itself after a pause, a resume or a network drop. **Disconnect** stops the link. If the White Cell certificate changes (another laptop, or its `certs` folder deleted), the link stops until you compare the fingerprint with the White Cell screen and accept it.
- An orange **WC · White Cell** badge appears in the header of every device while the White Cell is connected, and the IC's log records when it connects and disconnects.
- RFIs and RFCs have an **Addressed to** field: `WC` goes to the White Cell, `IC` stays in the team.
- Injects appear as a banner for the IC and 2IC with **Acknowledge**. The White Cell sees who acknowledged and how fast.
- When the WC answers an RFI or decides on an RFC, the author and the IC get a notification, and the answer or decision is added to the record.
