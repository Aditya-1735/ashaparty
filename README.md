# Watch Together

Watch the same movie in sync in a private room.

## Local setup

Install Node.js 22 or later, and put `ffmpeg` and `ffprobe` on your PATH. Run `npm ci`, copy `.env.example` to `.env` if you need different settings, then run `npm start`. The health check is at `http://localhost:3000/healthz`.

Run the unit and integration suite with `npm test`.

## Decisions

- `PORT=0` selects an available port for tests.
- Upload limits use binary units. For example, `MAX_UPLOAD_GB=20` allows 20 GiB.
