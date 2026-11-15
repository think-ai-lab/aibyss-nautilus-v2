/**
 * schema.ts — Event Envelope スキーマ検証 (G-6)
 *
 * AIBYSS_SCHEMA_PATH 環境変数、または隣の aibyss-workspace を自動探索する。
 */

import Ajv, { type AnySchema } from "ajv";
import addFormats from "ajv-formats";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

function findSchemaPath(): string {
  if (process.env.AIBYSS_SCHEMA_PATH) {
    return process.env.AIBYSS_SCHEMA_PATH;
  }
  // 隣の aibyss-workspace を自動探索
  const candidates = [
    resolve(__dirname, "../../aibyss-workspace/specs/event-envelope-0.1.schema.json"),
    resolve(__dirname, "../../../aibyss-workspace/specs/event-envelope-0.1.schema.json"),
  ];
  for (const candidate of candidates) {
    try {
      readFileSync(candidate);
      return candidate;
    } catch {
      // 次の候補へ
    }
  }
  throw new Error(
    "Event Envelope スキーマが見つかりません。AIBYSS_SCHEMA_PATH を設定してください。"
  );
}

const ajv = new Ajv({ allErrors: true });
addFormats(ajv);

const schemaPath = findSchemaPath();
// WHY: ajv.compile は AnySchema を要求する。unknown のままでは渡せないので型を付ける（検証は compile が行う）
const schema: AnySchema = JSON.parse(readFileSync(schemaPath, "utf-8"));
const validate = ajv.compile(schema);

export function validateEvent(event: unknown): void {
  if (!validate(event)) {
    const msg = ajv.errorsText(validate.errors);
    throw new Error(`Event Envelope 検証エラー: ${msg}`);
  }
}
