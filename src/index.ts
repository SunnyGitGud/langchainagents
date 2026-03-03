import "dotenv/config"
import fs from "node:fs/promises";
import path from "node:path"
import { fileURLToPath } from "node:url";
import { SqlDatabase } from "@langchain/classic/sql_db"
import { ChatGoogle } from "@langchain/google";
import { DataSource } from "typeorm";
import * as z from "zod"
import { tool } from "@langchain/core/tools";
import { SystemMessage } from "langchain";
import { createAgent } from "langchain";


const filename = fileURLToPath(import.meta.url);
const dirname = path.dirname(filename);
const localPath = path.join(dirname, "../olist.sqlite");

async function resolvePath() {
  try {
    await fs.access(localPath);
    return localPath;
  } catch {
    throw new Error("Db file not Found");
  }
}

let db: SqlDatabase | undefined;
async function getDb() {
  if (!db) {
    const dbPath = await resolvePath();
    const datasource = new DataSource({ type: "sqlite", database: dbPath });
    db = await SqlDatabase.fromDataSourceParams({ appDataSource: datasource });
  }
  return db
}

async function getSchema() {
  const db = await getDb();
  return await db.getTableInfo();
}

const DENY_RE = /\b(INSERT|UPDATE|DELETE|ALTER|DROP|CREATE|REPLACE|TRUNICATE)\b/i;
const HAS_LIMIT_TAIL_RE = /\blimit\b\s+\d+(\s*,\s*\d+)?\s*;?\s*$/i;

function sanitizeSqlQuery(q: any) {
  let query = String(q ?? "").trim();
  const semis = [...query].filter((c) => c === ";").length;
  if (semis > 1 || (query.endsWith(";") && query.slice(0, -1).includes(";"))) {
    throw new Error("multiple queries ");
  }
  query = query.replace(/;+\s*$/g, "").trim();

  if (!query.toLowerCase().startsWith("select")) {
    throw new Error("only select allowed");
  }
  if (!HAS_LIMIT_TAIL_RE.test(query)) {
    query += "LIMIT 5"
  }
  return query
}

const executeSqlSchema = z.object({
  query: z.string().describe("sqlite queries"),
});

const executeSql = tool(
  async ({ query }) => {
    const q = sanitizeSqlQuery(query);
    try {
      const result = await db?.run(q);
      return typeof result === "string" ? result : JSON.stringify(result, null, 2);
    } catch (e) {
      throw new Error(e?.message ?? String(e))
    }
  },
  {
    name: "execute_sql",
    description: "Execute a READ-ONLY SQLite SELECT query and return results.",
    schema: executeSqlSchema,
  }
);

const getSystemPrompt = async () => new SystemMessage(`You are a careful SQLite analyst.
Authoritative schema (do not invent columns/tables):
${await getSchema()}
Rules:
- Think step-by-step.
- When you need data, call the tool \`execute_sql\` with ONE SELECT query.
- Read-only only; no INSERT/UPDATE/DELETE/ALTER/DROP/CREATE/REPLACE/TRUNCATE.
- Limit to 5 rows unless user explicitly asks otherwise.
- If the tool returns 'Error:', revise the SQL and try again.
- Limit the number of attempts to 5.
- If you are not successful after 5 attempts, return a note to the user.
- Prefer explicit column lists; avoid SELECT *.
`);

const model = new ChatGoogle({
  model: "gemini-2.5-flash",
  apiKey: process.env.GOOGLE_API_KEY,
});

const systemPrompt = await getSystemPrompt();
const agent = createAgent({
  model,
  tools: [executeSql],
  systemPrompt,
});

const question = "can you tell me top selling orders"
const stream = await agent.stream(
  { messages: [{ role: "user", content: question }] },
  { streamMode: "values" }
);

for await (const step of stream) {
  const message = step.messages[step.messages.length - 1];
  console.log(
    `${message.type}: ${JSON.stringify(message.content, null, 2)}`)
}
