# Security

## Reporting a problem

Please use [private vulnerability reporting](https://github.com/abdullahafaq/drop/security/advisories/new) instead of a public issue.

## What Drop protects

| Against | How |
| --- | --- |
| The server, or anyone watching the network, reading files, names or text | Everything is sealed with AES-256-GCM before it leaves the page. The server never gets the secret. |
| The server putting itself in the middle | Keys come from CPace, a password-authenticated key exchange over the secret in the link or code. Both sides prove they know it before anything is sent. |
| Guessing the short code | One guess per attempt, and three wrong tries switch the code off. Someone who also knew which room to try would have about a 1 in 53,000 chance. Groups allow five wrong tries, about 1 in 32,000. The link's secret has 128 bits. |
| Not trusting any of this | Under "End-to-end encrypted" both pages show six digits made from the key. If they're the same, nobody is in between. |
| Strangers disturbing a room | Without the secret, someone who guesses a room's name can only take a place for up to 20 seconds (in a group, one of the 8). They can't end the room. |
| Others in a group | Every guest has a separate key exchange with the host and separate keys. The server only connects guests to the host, never to each other, and one guest's keys can't open what's sent to another. What a guest adds is meant for the whole group: the host's device opens it, checks it, and seals it again for each of the others. |
| Changed, repeated or reordered messages | Each direction on each route has its own key and a counter that only goes up. |
| Damaged files | The receiver hashes what it wrote and compares it with the sender's SHA-256. A file that differs is deleted. |
| Hostile names and contents | Paths are cleaned, text is only ever shown as text, and files are always saved as plain data, never opened on this site. |

## What it doesn't

- **Whoever has the link or code can be the second device, or join the group.** Send it only to the people it's for, over a channel you trust. In a group you can see who joined, lock the room and remove somebody. **The host's device can read, and could change, everything that's added to a group,** so join groups of people you trust. Names are whatever people typed, as passed on by the host; compare the six digits if it matters who somebody is.
- **You trust the site's code.** A server that served changed JavaScript could break any web app's encryption. The code here is what's deployed, and you can host your own copy.
- **The other person sees your network address** when you connect directly, as with any direct connection. The server sees both addresses. It doesn't store them.
- **The camera** is only used while you scan a QR code. The pictures are read on your device and never kept or sent.
- **The server can tell** when devices are connected, how many are in a group, and how much sealed data it passes on.
- **Drop doesn't scan files.** Treat them like any other file from that person.
- Received files wait in the browser's private storage. They're deleted the next time Drop is opened after the tab was closed.

The code hasn't had an independent audit. The curve and hash functions come from [noble](https://paulmillr.com/noble/), and AES and HKDF from the browser. The CPace code passes the test vectors of [draft-irtf-cfrg-cpace-21](https://datatracker.ietf.org/doc/draft-irtf-cfrg-cpace/).
