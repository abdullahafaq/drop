# How Drop works, step by step

Numbers and limits are in [`src/shared/config.ts`](../src/shared/config.ts).

## 1. The invitation

The host's browser makes two secrets: 128 random bits for the link, and four letters for the short code. It asks the server for a room and gets a name back.

```
link   https://drop.iabd.dev/#BCDF.<22 characters>
code   BCDF-GHJK
```

The room name (`BCDF`) goes to the server. The part after the dot or dash never does. The page removes it from the address bar at once and keeps it in session storage, so a reload works.

## 2. The room (`worker/`)

A room is one Durable Object with two seats (more in a group, see section 7). A random token per browser tab holds a seat, so a reload gets it back. The server passes on two kinds of messages: the four steps below as JSON, and sealed messages as binary data it can't read. It stores the two tokens and how much was relayed, and deletes both when the room ends.

## 3. Agreeing on keys (`src/crypto/pairing.ts`)

CPace over ristretto255 with SHA-512, as initiator (guest) and responder (host).

| Step | From | Contents |
| --- | --- | --- |
| `hello` | guest | link or code, 16 random bytes (the session id), its public share |
| `answer` | host | its public share |
| `confirm` | guest | proof that it has the key |
| `welcome` | host | proof that it has the key |

The room name and the kind of secret are part of the calculation. The guest proves itself first, so a guest with a wrong secret learns nothing. A wrong proof costs it its seat.

HKDF-SHA-256 turns the result into seven values: a proof for each side, an AES-256-GCM key for each direction on each route (direct, server), and six digits that both pages show, so people can compare them.

The host counts wrong short codes and keeps the count with its seat, so a reload doesn't reset it. It answers one `hello` per connection. The keys can't be exported, and exist only while both pages are open. A reload starts from new ones.

## 4. Sealed messages (`src/crypto/seal.ts`)

```
| counter, 8 bytes | AES-GCM( kind, 1 byte | message ) | tag, 16 bytes |
```

The nonce is 12 bytes: four zero bytes, then the counter as a big-endian 64-bit number. The counter starts at 1 and only goes up; the receiver refuses anything that isn't higher than the last one.

## 5. The direct route (`src/net/direct.ts`)

The host offers a WebRTC data channel. Offers, answers and network addresses travel as sealed messages, so the server can't read or swap them. For the first 6 seconds files wait for this route. After that they go through the server, and move over when a direct route opens. If it breaks, the host tries up to four more times.

WebRTC encrypts as well. Drop's own layer is on top, so both routes have the same protection.

## 6. Files (`src/transfer/`)

Messages are defined and checked in [`protocol.ts`](../src/transfer/protocol.ts).

1. The sender **offers** names and sizes, with a random `uid` for each bundle and text. A folder of more than 5,000 files is split into parts, and text of more than 10,000 characters is sent as a file. For the first 60 photos in a bundle it also sends a **preview**, a JPEG of 192×192 pixels and at most 30 KB. Nothing else is sent until the receiver asks.
2. The receiver says what it **wants**: up to four files at a time, each from a byte position and with a turn number. The list always replaces the previous one, so starting, pausing, cancelling and resuming are the same message.
3. The sender reads the file in order, adds each block to its SHA-256, and sends **chunks** of 60 KB.
4. A worker writes them to the browser's private storage and hashes what it writes. Every 512 KB the receiver reports what it **got**. The sender never has more than 16 MB (2 MB through the server) unconfirmed, so a slow disk slows the sender down.
5. **Done** carries the sender's SHA-256. If the size and hash match, the file is saved and the receiver says it **has** it. If not, it's deleted.

A folder is saved as one zip, which is put together in private storage rather than in memory. Up to 50 loose files are saved one by one.

Only the host can end a room. A guest that disconnects asks the host with a sealed message, because the server can't tell whether a guest knows the secret.

After any interruption both sides say everything again: offers, texts, and what's wanted from which position. Repeats do no harm. A gap in the chunks starts a new turn from the last good byte, and chunks from older turns are ignored.

## 7. Groups (`src/net/group.ts`)

A group is up to 8 separate connections of the kind described above, all with the same host. Each guest pairs with the host on its own (section 3) and gets its own keys, digits and direct route. Guests have no connection to each other.

The link is `https://drop.iabd.dev/group#BCDF.<22 characters>`. The room is opened with `group: true`, and the server says so in its first message, so a code typed on the wrong page leads to the right one.

- **Addresses.** The server gives every guest a number that's never used twice in a room. The host has one connection to the server for everybody: its JSON messages carry `to` or `from`, and its sealed messages start with the number as two bytes. The server removes or adds those, so a guest speaks exactly the same protocol as in a room for two.
- **Places.** 8 guests can be connected at a time. The place of one that dropped out is kept for 90 seconds, and afterwards as long as there's room.
- **Leaving.** A guest says goodbye to the host with a sealed message, and the host frees its place. Only the host can end the room.
- **Locking and removing.** `lock` makes the server refuse tokens it hasn't seen. Members keep theirs, so they can reload. Removing somebody also locks the room, because they still know the link.
- **Short codes.** Five wrong tries switch the code off. Tries that aren't settled yet are held against the limit, and more people wait until there's room, so guessing in parallel gives nobody extra tries. Whoever paired with the short code is then given the link's secret, sealed, so they can come back after the code was switched off.
- **Names.** Each side can say what to call it (`name`). It's sealed like everything else and cleaned on arrival. Others see it on what that person added.
- **Files.** The host numbers and hashes each file once and offers it to everybody. Each guest asks for it and is sent it separately.
- **Passing on.** What a guest offers, the host offers to all the others at once, with the same `uid` and the sender's name in `from`. It fetches the files itself, and starts sending each one as soon as it has arrived and its SHA-256 matched. Whoever asks earlier is told **later**, asks for something else meanwhile, and hears when it's **here**. There are no keys between guests: each step is an ordinary transfer with the keys of that pair, so the host's device sees everything. If the guest takes something back, or leaves or stays away for 90 seconds before the host has it, the host withdraws it. The host passes on up to 100 bundles and 100 texts for each guest.
- **Starting over.** If the host's page is reloaded, guests offer their things again, and the host passes them on again. A page that has something with that `uid` and size already keeps it and says it **has** it. It ignores a `uid` of its own.
