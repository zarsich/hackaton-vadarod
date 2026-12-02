// Parser limits are stricter than the 5 MiB HTTP transport budget because decoded
// cell text can be several times larger than the compressed upload.
export const datasetLimits=Object.freeze({
  maxBytes:5*1024*1024,
  maxSheets:20,
  maxColumns:40,
  maxRows:5000,
  maxCellChars:1000,
  maxHeaderChars:120,
  maxNameChars:70,
  maxTitleChars:70,
  // Effective budget for decoded, materialised cell text of one upload (all sheets together).
  // It is deliberately below the 5 MiB transport size: expansions such as shared strings or
  // repeated inline values may not turn a small file into a huge SQLite JSON document.
  maxTextChars:2*1024*1024,
  maxTextCharsPerOwner:3*1024*1024,
  maxWorkspaceDraftChars:8*1024*1024,
  maxWorkspaceTextChars:12*1024*1024,
  maxWorkspaceDrafts:240,
  maxCsvChars:6*1024*1024,
  maxCsvLineChars:100000,
  maxZipBytes:30*1024*1024,
  maxZipEntries:1024,
  maxZipRatio:60,
  previewRows:5,
  maxDraftsPerSession:8,
  draftsPerOwner:200,
  maxViewsPerOwner:300,
  maxRowsPerView:5000,
  maxRowsPerOwner:50000,
  maxCellsPerOwner:800000,
  draftTtlMs:30*60*1000,
  pendingTtlMs:60*60*1000
});
