# Drop

[![A file is dropped on one device, sent to another, and checked when it arrives](docs/drop.webp)](https://drop.iabd.dev)

Send files, folders and text straight to another device. Open [drop.iabd.dev](https://drop.iabd.dev), add your files, and open the link (or scan the QR code, or type the short code) on the other side.

- **End-to-end encrypted.** AES-256-GCM, with keys only the two devices have.
- **Checked.** A file is only saved if its SHA-256 matches the sender's, and you can see the hash.
- **Full quality.** Nothing is compressed or converted.
- **Direct.** Devices connect to each other (WebRTC) where the network allows. Otherwise the sealed data passes through the server, which can't read it and doesn't store it.
- **Picks up where it left off** when a connection drops, as long as both pages stay open.
- **For two devices or a group.** [Group drop](https://drop.iabd.dev/group) sends to up to 8 people at once.
- No app, account, ads or trackers.

## What you can do

- **Send** files, whole folders and text, both ways. Pick them, drop them, or paste anywhere on the page.
- **Connect** by link, by typing eight letters, or by scanning the QR code with the camera.
- **Look inside a folder** before you download it. It arrives as a zip; loose files arrive one by one.
- **Save photos and videos to your phone's photo library.** On an iPhone that goes through the share menu, because a website can't do it by itself. On Android they're in the gallery under Downloads. A zip is there if you want one.
- **Pause and resume** a download, or fetch everything at once.
- **Switch on auto-download** when both devices are yours. It's off until you do.
- **Open links** you were sent with one click, and tell photos apart by their previews before you download them.
- **Check the connection:** both devices show the same six digits, and you can see which way your files travel.
- **Do something else meanwhile.** The tab shows the progress, and a soft sound tells you when it's done.
- **Install it** like an app, from your browser's menu.

## Sending to several people

Open [drop.iabd.dev/group](https://drop.iabd.dev/group), add your files, and share one link or code. Everybody downloads at their own pace, and whoever joins later still gets everything.

- See who's in, and who has each file.
- Lock the room when everyone is there, or remove somebody. Only you can close it.
- Everybody can add things, and everybody gets them, with the name of whoever added them.
- Each person has their own keys and their own connection to you. Your device passes on what the others add, so it can read all of it, needs room for it, and uploads one copy for each person.

## Limits

- Both pages have to be open at the same time.
- A link joins two devices (a group link up to 8 people and you) and lasts up to 12 hours.
- Photo previews are for JPG, PNG, WebP, GIF, AVIF and HEIC files up to 40 MB. HEIC needs Safari, or a browser that can decode H.265 (Chrome can on Macs and most phones).
- iPhones turn HEIC photos into JPG when you pick them from Photos on a website. Pick them from Files to send the original.
- Received files need free space in the browser's private storage before they're saved. Where a browser has none (some private windows), they're held in memory, up to 1 GB.
- Without a direct connection, one link can send about 2 GB through the server. A group shares that.
- As with every web app, you trust the site to serve the code that's published here. [SECURITY.md](SECURITY.md) says more.

## How it's built

TypeScript without a framework, on Cloudflare Workers.

| Folder | What's in it |
| --- | --- |
| `src/crypto` | Key exchange (CPace), sealed messages, links and codes |
| `src/net` | Room connection, direct connection, the secure link on top of both, and groups of links |
| `src/transfer` | What's offered, what's fetched, storage and checking |
| `src/ui` | The two pages (`app.ts` for two devices, `group-app.ts` for groups), and the dithered water behind them |
| `parts` | Pieces of HTML both pages use |
| `src/shared` | Limits and message types used by the page and the server |
| `worker` | The room server: introduces devices to each other and passes on sealed messages |

[docs/PROTOCOL.md](docs/PROTOCOL.md) describes every step, from the link to the last byte.

## Run it

You need Node 22 or later.

```sh
npm install
npm run dev     # http://localhost:8787
npm run check   # types, lint, tests, build
npm run e2e     # two real browsers (first time: npx playwright install chromium)
```

To host your own copy:

1. In `wrangler.jsonc`, change `name` and `routes`.
2. Replace `drop.iabd.dev` in `index.html`, `group.html`, `public/_headers`, `public/robots.txt` and `public/sitemap.xml`.
3. Run `npm run deploy`.

## License

[MIT](LICENSE). Made by [byabd](https://byabd.com).
