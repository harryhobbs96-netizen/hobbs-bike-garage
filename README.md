# Hobbs Bike Garage

3D bike garage with service timers. Deployed on Netlify from this repo: every push to `main` publishes the site.

- `public/` is the app (index.html, models, service worker)
- `netlify/functions/state.mts` stores the garage data in Netlify Blobs; editing needs the `GARAGE_PASSCODE` environment variable set in Netlify
- `netlify/functions/strava.mts` links Strava gear distance (needs `STRAVA_CLIENT_ID`, `STRAVA_CLIENT_SECRET`)
- `netlify/functions/cowboy.mts` reads the Cowboy's mileage and battery through Cowboy's unofficial app API, as the community Home Assistant integration does (needs `COWBOY_EMAIL`, `COWBOY_PASSWORD`). Only mileage and battery figures are returned, never location
