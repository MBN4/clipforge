# Clipforge → YouTube with n8n

`clipforge-youtube.json` is an n8n workflow that finds a popular long video, has Clipforge cut it into
vertical clips with burned-in subtitles, writes a title, description and tags for each, and uploads them
to your YouTube channel.

It starts in two ways:

- **Every day**: checks the newest 50 uploads of each channel in **Settings** and takes the one with the most
  views per day that hasn't been clipped yet.
- **Clip any video (form)**: paste any link Clipforge can download.

> Only post clips you have permission for: your own videos, or creators with a clipping programme. Otherwise
> YouTube can remove the clips, and three copyright strikes can close your channel. Naming the creator in the
> description doesn't change that.

## Setup

1. **Clipforge**: start it (`npm run dev`) and install speech-to-text with `pip install faster-whisper`.
   Without it there are no subtitles, and the workflow refuses to post.
2. **Import**: in n8n, create a workflow, open the **⋯** menu → **Import from file** → `clipforge-youtube.json`.
3. **YouTube access** (once):
   1. In [Google Cloud Console](https://console.cloud.google.com), create a project and enable **YouTube Data API v3**.
   2. Set up the OAuth consent screen and add your own Google account as a test user.
   3. Create an **OAuth client ID** of type *Web application*. As redirect URI, use the one n8n shows in a new
      **YouTube OAuth2 API** credential.
   4. Paste the client ID and secret into that credential and sign in with the account that owns the channel.
4. **Choose that credential** in 4 nodes: *Find channel*, *Latest uploads*, *Views and length*, *Upload to YouTube*.
5. Check the **Settings** node, open the form with **Execute workflow**, and try one video.
6. Turn the workflow on (**Publish** / **Active**). The daily run needs n8n and Clipforge to be running at that time.

## Settings

| Name | Meaning |
|---|---|
| `clipforgeUrl` | Where Clipforge runs. If n8n is in Docker: `http://host.docker.internal:3000`. If `localhost` is refused: `http://127.0.0.1:3000` |
| `channels` | Channels to watch, separated by commas: `@handle`, channel link, or `UC...` id |
| `minViews`, `minMinutes`, `maxAgeDays` | What counts as a viral long video |
| `clipsPerVideo` | Clips per video (the form can override it) |
| `pickMode` | `peaks` = most-watched moments, `auto` = strongest moments in the transcript |
| `privacy` | `private` (default), `unlisted` or `public` |
| `minutesBetweenPosts` | With `public`, the first clip goes out at once and YouTube publishes the others this far apart |
| `extraTags`, `categoryId`, `madeForKids` | Added to every upload (24 = Entertainment) |
| `requireSubtitles` | Post nothing if speech-to-text didn't run |
| `maxHours` | Stop waiting for Clipforge after this long |

## Good to know

- **Videos stay private even with `public`?** Google locks uploads from API projects it hasn't audited to private.
  Ask for the audit with the *YouTube API Services - Audit and Quota Extension* form, or publish by hand in YouTube Studio.
- **Sign-in stops working after a week?** Google ends sign-ins after 7 days while the consent screen is in *Testing*. Switch it to *In production*.
- **"Forbidden" on upload** usually means the daily API limit is used up, or the credential has no access to the channel.
- A failed run shows red under **Executions** with the reason. The clips are still in Clipforge's Library.
- A video is clipped automatically only once, even if it failed. To do it again, paste its link in the form.
