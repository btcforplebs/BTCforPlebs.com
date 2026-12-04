# BTCforPlebs.com

The BTCforPlebs website: our services, the apps we're building, browser tools and plain-language guides.

## Run it locally

```bash
npm install
npm start
```

Then open the address it prints.

## What's here

- `public/` holds the site. Every page is plain HTML and CSS.
- Service status on the home page is checked by the visitor's browser (`public/assets/js/status.js`). There is no status backend.
- `server.js` serves `public/`, including `/.well-known/nostr.json` for NIP-05 names.
