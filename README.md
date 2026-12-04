# Hobbs Bike Garage

3D bike garage with service timers. Deployed on Netlify from this repo: every push to `main` publishes the site.

- `public/` is the app (index.html, models, service worker)
- `netlify/functions/state.mts` stores the garage data in Netlify Blobs; editing needs the `GARAGE_PASSCODE` environment variable set in Netlify
