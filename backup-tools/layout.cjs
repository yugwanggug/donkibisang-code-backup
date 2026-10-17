"use strict";

const fs = require("node:fs");

const PROFILE_FILE = "/etc/npay/backup-layout.json";

function readProfile(file = PROFILE_FILE) {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (error.code === "ENOENT") return "legacy";
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== 0
      || (stat.mode & 0o022) || stat.size > 1024) {
    throw new Error("Backup layout configuration is insecure");
  }
  const value = JSON.parse(fs.readFileSync(file, "utf8"));
  if (Object.keys(value).join(",") !== "profile"
      || value.profile !== "preserved-release-v1") {
    throw new Error("Unsupported backup layout profile");
  }
  return value.profile;
}

const profile = readProfile();
const preserved = profile === "preserved-release-v1";
const appRoot = preserved ? "/opt/npay/current/application" : "/opt/npay";
const runtimeCurrent = preserved ? "/opt/npay/current/runtime/current" : "/opt/npay-runtime/current";

module.exports = {
  readProfile, profile, preserved, appRoot, runtimeCurrent,
  sourceRoot: preserved ? "/opt/npay-backup-source/current" : appRoot,
  activeNode: `${runtimeCurrent}/bin/node`,
};
