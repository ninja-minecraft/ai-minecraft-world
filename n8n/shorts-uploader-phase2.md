# Shorts uploader — phase 2 design

Completed as direct publication: new, unmarked MP4 files upload to YouTube as
`public` immediately. The Drive-triggered workflow does not send an approval
message or wait for a human response.

The public export reads the watched Drive folder from
`$env.SHORTS_DRIVE_FOLDER_ID`. Configure that environment variable in n8n
before importing, rather than committing a private folder identifier.

Existing files already marked `n8nShortsUploaded` bypass upload and proceed only
to the normal Posted-folder reconciliation. Failed uploads leave the files in
place. Move failures remain visible, with the metadata rollback preserved.
