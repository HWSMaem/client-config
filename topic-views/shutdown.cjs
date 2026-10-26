"use strict";
// Installed only for the optional topic-views composition.
function installShutdown({ server, service, process: runtime = process, logger = console }) {
  let closing;
  const shutdown = () => {
    if (!closing) closing = (async () => {
      try {
        // Stop accepting connections and drain responses before compacting NeDB.
        try {
          await new Promise((resolve, reject) => server.close((e) => e ? reject(e) : resolve()));
        } finally {
          await service.close();
        }
        logger.log("Topic views shutdown complete");
      } catch {
        runtime.exitCode = 1;
        logger.error("Topic views shutdown failed");
      }
    })();
    return closing;
  };
  runtime.on("SIGTERM", shutdown);
  runtime.on("SIGINT", shutdown);
  return shutdown;
}
module.exports = { installShutdown };
