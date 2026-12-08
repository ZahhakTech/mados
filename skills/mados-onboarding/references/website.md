# The website

You write the website yourself, as files on the owner's computer or wherever you keep files, and upload them. madOS's AI page drafting is never used for this: it charges the owner's Wallet, and you can do it for free.

## What a madOS site is

A Site is a small code project. Read the description of `sites.files.write` with `search` for the exact rules; in short:

- `styles.json`: design tokens, CSS and fonts. Put `@import "tailwindcss";` in its CSS to use Tailwind classes. A font's address is a font file: a plain `https://` address with no `@` or `;` in it, or a file under `/assets/`.
- `components/<Name>.jsx`: React components, each the default export, importing only React, the project's other components and the packages that description lists.
- `pages/<page id>.json`: each page, `{ format: 1, kind: "web", seo, body }`, whose body places components, your own as `{ type: "custom/<Name>", props }`.
- `assets/<path>`: pictures and other files, as base64.

## Steps

1. **Agree the pages and words** with the owner: usually a home page with what they do, where and how to book or ask for a quote, and a few services. Use their real details; never invent reviews, prices, awards or photos.
2. **Create the Site** as a blank website (`sites.projects.create`), then read its files (`sites.files.read`) to see the page ids, the shape of each file and the `version`.
3. **Write the files locally** in a folder (`site/`), in that shape. Link the form you built by its `url`, and the booking page by the app's address followed by the Calendar's `link`.
4. **Upload them** with one `execute` that carries the files' text and passes `expectedVersion`:

   ```js
   async () => {
     const files = [
       { path: "styles.json", content: "{ ... }" },
       { path: "components/Hero.jsx", content: "export default function Hero() { ... }" },
       { path: "pages/<page id>.json", content: "{ \"format\": 1, ... }" },
     ];
     const saved = await madOS.sites.files.write({ projectId: "<id>", files, expectedVersion: 1 });
     return { version: saved.version, warnings: saved.warnings };
   }
   ```

   A script holds at most 100,000 characters. For a bigger site, upload in several scripts, each passing the `version` the last one answered. Keep pictures small (compressed, under about 60 KB each), or ask the owner to upload large photos in the app and use their addresses.
5. **Check it builds** with `sites.builds.start`. If it fails, the answer names the file and the error: fix it locally and upload again.
6. **Preview it:** `sites.previews.create` gives a link that works for 15 minutes. Send it to the owner and change what they ask.
7. **Publish on their yes** with `sites.projects.publish`, and give them the live address (`live.url` in its answer). A domain of their own is connected in the app.

Keep the local folder: it is the owner's copy, and the next change starts from it (read the files again first, in case someone edited the Site in the app).
