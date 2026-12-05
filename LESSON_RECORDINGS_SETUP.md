# Lesson recordings: Google Drive setup

The portal now uses recordings made in Jitsi with **Record on this device**. Teachers stop the recording after class, take attendance, then upload the saved video from **Lessons Tracker**. The browser uploads directly to Google Drive using a resumable upload, so large files do not pass through Supabase Storage.

## Before enabling uploads

1. Choose a school-owned Google account for the Drive folder and confirm it has enough storage. A personal Google account has up to 15 GB shared across Drive, Gmail, and Photos; lesson videos can fill this quickly.
2. In Google Cloud, create or select a project, enable the Google Drive API, and create OAuth credentials for a server-side web application. Request the narrow `drive.file` scope and obtain an OAuth refresh token for the school account. Keep the client secret and refresh token private; do not put them in site JavaScript or commit them to this repository.
3. Run `migration_18_lesson_recordings_drive.sql` in the Supabase SQL editor after the existing portal migrations.
4. Set Supabase Edge Function secrets for `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`, and `ALLOWED_ORIGINS`. `ALLOWED_ORIGINS` must include the live portal origin (for example `https://ckhinternationalschool.com`). Optional settings are `DRIVE_FOLDER_NAME` and `MAX_UPLOAD_GB` (defaults to `CKH Lesson Recordings` and 4 GB).
5. Deploy the `lesson-uploads` Edge Function. It creates the Drive folder on the first upload and stores the folder ID in `lesson_drive_settings`.

Until these steps are complete, the upload page reports that Drive is not connected and keeps the upload button disabled. The database migration is separate from deployment; both are required.

## Sharing and deletion

To let students watch without requiring them to sign in to a Google account, uploaded videos are shared as **anyone with the link — viewer**. The portal only displays the link to signed-in staff and students whose portal access is unlocked, but a person who receives a copied link may open it. Upload only lesson recordings approved for student sharing. An admin or the uploading teacher can delete a recording from the portal; deletion removes the Drive file too.

Google Drive's resumable upload flow is documented at [Google Drive API: upload file data](https://developers.google.com/workspace/drive/api/guides/manage-uploads). Permission behavior is documented at [Google Drive API: sharing files](https://developers.google.com/workspace/drive/api/guides/manage-sharing).
