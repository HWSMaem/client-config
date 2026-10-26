"use strict";
const { backupOffline, restoreOffline } = require("./backup.cjs");
async function main(args) {
  if (args.length < 4 || args[3] !== "--offline-confirmed")
    throw Object.assign(Error(), { code: "OFFLINE_REQUIRED" });
  if (
    args.length !== 4 ||
    args[3] !== "--offline-confirmed" ||
    !["backup", "restore"].includes(args[0])
  )
    throw Object.assign(Error(), { code: "INVALID_ARGUMENTS" });
  if (args[0] === "backup")
    await backupOffline({
      source: args[1],
      destination: args[2],
      offlineConfirmed: true,
    });
  else
    await restoreOffline({
      backup: args[1],
      destination: args[2],
      offlineConfirmed: true,
    });
  process.stdout.write(
    args[0] === "backup" ? "BACKUP_CREATED\n" : "RESTORE_CREATED\n",
  );
}
main(process.argv.slice(2)).catch((e) => {
  process.stderr.write((e.code || "BACKUP_IO") + "\n");
  process.exitCode = 1;
});
