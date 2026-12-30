# Squish

**Live at [squish.jerondev.com](https://squish.jerondev.com)**

Squish is a fork of [Squoosh](https://github.com/GoogleChromeLabs/squoosh) with:

- Batch mode: drop, pick or paste many images, set one format/quality/size, compress them in parallel, then download a zip or save straight into a folder. Settings changes wait for Apply.
- Never makes files bigger: if a result is larger than the original, the original is kept.
- HEIC/HEIF (iPhone photo) support.
- Opens from Finder's "Open with" once installed, and accepts multiple shared files.
- No analytics. Nothing leaves your device.

Deploy (Cloudflare, see `wrangler.jsonc`): `npm run deploy`

## Privacy

Squish does not send your images anywhere: all compression happens on your device. It has no analytics or tracking. (The Google Analytics described in the original README below was removed in this fork.)

The original Squoosh README follows.

---

# [Squoosh]!

[Squoosh] is an image compression web app that reduces image sizes through numerous formats.

# Privacy

Squoosh does not send your image to a server. All image compression processes locally.

However, Squoosh utilizes Google Analytics to collect the following:

- [Basic visitor data](https://support.google.com/analytics/answer/6004245?ref_topic=2919631).
- The before and after image size value.
- If Squoosh PWA, the type of Squoosh installation.
- If Squoosh PWA, the installation time and date.

# Developing

To develop for Squoosh:

1. Clone the repository
1. To install node packages, run:
   ```sh
   npm install
   ```
1. Then build the app by running:
   ```sh
   npm run build
   ```
1. After building, start the development server by running:
   ```sh
   npm run dev
   ```

# Contributing

Squoosh is an open-source project that appreciates all community involvement. To contribute to the project, follow the [contribute guide](/CONTRIBUTING.md).

[squoosh]: https://squoosh.app
