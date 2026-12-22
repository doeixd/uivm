import { describe, expect, it } from "vitest";
import * as rootPkg from "../src/index.js";
import * as corePkg from "../src/core.js";
import * as clientPkg from "../src/client.js";
import * as serverPkg from "../src/server.js";
import * as domPkg from "../src/dom.js";
import * as testingPkg from "../src/testing.js";
import * as drizzlePkg from "../src/drizzle.js";
import * as rpcPkg from "../src/rpc.js";

describe("@doeixd/uivm umbrella & subpath exports", () => {
  it("exposes all expected runtime entrypoints with clean server/client separation", () => {
    expect(typeof rootPkg.defineView).toBe("function");
    expect(typeof rootPkg.h.keyedList).toBe("function");
    expect(typeof corePkg.parseDeltaFrame).toBe("function");
    expect(typeof clientPkg.createClient).toBe("function");
    expect("createServer" in clientPkg).toBe(false);
    expect(typeof serverPkg.createServer).toBe("function");
    expect("createClient" in serverPkg).toBe(false);
    expect(typeof domPkg.mount).toBe("function");
    expect(typeof testingPkg.createMemoryHarness).toBe("function");
    expect(typeof drizzlePkg.tableFromDrizzle).toBe("function");
    expect(typeof rpcPkg.createRpcServerBridge).toBe("function");
    expect(typeof rpcPkg.createTransportFromRpcClient).toBe("function");
    expect("IvmRpcGroup" in clientPkg).toBe(false);
  });
});
