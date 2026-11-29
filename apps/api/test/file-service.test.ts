import assert from "node:assert/strict";
import test from "node:test";
import type { DatabaseClient } from "@azalea-router/database";
import { FileService } from "../src/storage/file-service.js";
import type { FileScanner } from "../src/storage/file-scanner.js";
import type { PrivateObjectStorage } from "../src/storage/private-object-storage.js";

const userId = "00000000-0000-4000-8000-000000000001";

function createService() {
  const calls = { storage: 0, scanner: 0 };
  const storage: PrivateObjectStorage = {
    put: async (bytes) => {
      calls.storage += 1;
      return { key: "00000000-0000-4000-8000-000000000002", size: bytes.byteLength };
    },
    get: async () => Buffer.alloc(0),
    delete: async () => {},
  };
  const scanner: FileScanner = {
    scan: async () => {
      calls.scanner += 1;
      return { verdict: "clean", engine: "test" };
    },
  };
  return {
    service: new FileService({} as DatabaseClient, storage, scanner),
    calls,
  };
}

const validInput = {
  userId,
  originalFilename: "notes.txt",
  mimeType: "text/plain",
  bytes: Buffer.from("safe test content", "utf8"),
};

test("file upload rejects non-Buffer bodies before storage or scanner access", async () => {
  const { service, calls } = createService();
  await assert.rejects(
    service.upload({
      ...validInput,
      bytes: { type: "Buffer", data: [115, 97, 102, 101] } as unknown as Buffer,
    }),
    /FILE_INPUT_INVALID/,
  );
  assert.deepEqual(calls, { storage: 0, scanner: 0 });
});

test("file upload rejects malformed or oversized metadata before storage access", async () => {
  const invalidInputs = [
    { ...validInput, userId: "not-a-uuid" },
    { ...validInput, originalFilename: "x".repeat(1025) },
    { ...validInput, mimeType: 7 as unknown as string },
    { ...validInput, mimeType: "text/plain".repeat(30) },
    { ...validInput, conversationId: "not-a-uuid" },
  ];

  for (const input of invalidInputs) {
    const { service, calls } = createService();
    await assert.rejects(service.upload(input), /FILE_INPUT_INVALID/);
    assert.deepEqual(calls, { storage: 0, scanner: 0 });
  }
});
