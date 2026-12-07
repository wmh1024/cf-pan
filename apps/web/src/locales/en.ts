/** English messages, keyed by the Chinese source string. Split by area to keep files manageable. */
import admin from "./en/admin";
import common from "./en/common";
import files from "./en/files";

export const en: Record<string, string> = { ...common, ...files, ...admin };
