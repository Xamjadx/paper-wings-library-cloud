# Paper Wings Library

**Paper Wings Library** is a calm, eye-comfortable, multilingual Direct-to-Amazon online bookstore with a real-time Cloud Firestore catalog, Google Sign-In Publisher Studio, and server-side Amazon metadata extraction.

- **Live Storefront:** https://paper-wings-library.cloud.run

## Key Features

- **Direct-to-Amazon Bookstore:** Clean read-only visitor storefront with Paperback & Kindle edition selectors, live search (title, author, ISBN, category), sorting, Grid & Category Shelves views, and realistic zero-placeholder counters.
- **6-Language Internationalization:** English (default, LTR), العربية (full RTL), 中文, Français, हिन्दी, and Deutsch, plus optional per-book localized title and description overrides (`title_ar`, `description_ar`, etc.).
- **Eye-Comfort Dual Theme:** Toggleable **Warm Daylight** (`#FAF7F2` / `#1B3252`) and **Cozy Deep Navy Night** (`#0E1A2B` / `#F4EFE6`) palettes.
- **Cloud Database & Owner Protection:** Real-time Cloud Firestore Enterprise backend (`/books/{bookId}` and `/settings/store`) protected by least-privilege `firestore.rules` restricting all writes strictly to the verified library owner authenticated via Google Sign-In.
- **Publisher Studio:** Accessed discreetly via the footer lock icon for authorized owners only — includes Amazon Auto-Fill (`/api/amazon-autofill`), Quick-Paste extraction, cover image optimization, custom categories, book duplication & reordering (↑/↓), branding/social settings, Visitor Preview mode, and JSON backup/import.
- **SEO & Accessibility:** SVG emblem favicon, Open Graph & Twitter Card metadata, dynamic Schema.org JSON-LD `ItemList`/`Book` markup, `>= 44px` touch targets, and strict XSS/URL sanitization.

## Project Structure

```text
paper-wings-library-cloud/
├── server.js                    # Express server, Firebase Admin auth & /api/amazon-autofill
├── package.json                 # Node.js start script & Bun client build script
├── firestore.rules              # Least-privilege Firestore security rules
├── firebase-blueprint.json      # Firestore data model schema
├── firebase-applet-config.json  # Firebase Web SDK & database configuration
├── .firebaserc                  # Google Cloud / Firebase project binding
├── public/
│   ├── index.html               # Storefront & Publisher Studio UI
│   ├── favicon.svg              # Paper Wings vector emblem favicon
│   └── assets/
│       └── app.js               # Compiled client bundle
└── src/
    ├── app.js                   # Client application logic & Firestore listeners
    ├── firebase.js              # Firebase SDK initialization & structured error handling
    └── i18n.js                  # 6-language dictionary & 7 built-in curated categories
```

## Local Development

```bash
bun install
bun run build
npm start
```

The server listens on `PORT` (defaults to `8080`).
