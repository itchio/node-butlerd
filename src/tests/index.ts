require("debug").enable("butlerd:*");
import * as which from "which";
import { Instance } from "..";
import { Client } from "../client";
import { IButlerOpts } from "../instance";
import { InternalCode, RequestError } from "../support";
import * as messages from "./test_messages";
import { CONNECTION_TIMEOUT } from "../conversation";

const inElectron = (process as any).type === "browser";

async function main() {
  let exitCode = 0;
  try {
    if (inElectron) {
      await new Promise((resolve, reject) => {
        setTimeout(() => {
          reject(new Error("app wasn't ready in 5s, what"));
        }, 5 * 1000);
        require("electron").app.on("ready", resolve);
      });
    }
    await testNaive();
    await testCancelConversation();
    await testCancelInstance();
  } catch (e) {
    console.error(e instanceof Error ? e.stack : String(e));
    exitCode = 1;
  } finally {
    if (inElectron) {
      require("electron").app.exit(exitCode);
    } else {
      process.exit(exitCode);
    }
  }
}

function butlerOpts(): IButlerOpts {
  return {
    butlerExecutable: which.sync("butler"),
    args: [
      "--dbpath",
      "./tmp/butler.db",
      "--destiny-pid",
      `${process.pid}`,
      "--log",
    ],
  };
}

async function testCancelInstance() {
  console.log(`Running cancel instance tests`);
  let s = new Instance(butlerOpts());
  const client = new Client(await s.getEndpoint());
  await s.cancel();
  let rejected = false;
  console.log(`Firing client.call`);
  client
    .call(messages.VersionGet, {})
    .then((result) => {
      console.log(`VersionGet resolved`, result);
    })
    .catch(() => {
      console.log(`VersionGet rejected`);
      rejected = true;
    });
  console.log(`Waiting slightly longer than timeout...`);
  await new Promise((resolve, reject) => {
    setTimeout(resolve, CONNECTION_TIMEOUT + 300);
  });
  assertEqual(s.cancelled, true, "instance was cancelled");
  assertEqual(rejected, true, "version.get call was rejected");
}

async function testCancelConversation() {
  console.log(`Running cancel conversation tests...`);
  let s = new Instance(butlerOpts());

  const client = new Client(await s.getEndpoint());

  {
    let callErr: Error | undefined;
    try {
      await client.call(messages.TestDoubleTwice, { number: 4 }, (conv) => {
        conv.onRequest(messages.TestDouble, async (params) => {
          await new Promise((resolve, reject) => {
            setTimeout(
              () => reject(new Error("TestDouble should not fail this way...")),
              1000,
            );
          });
          return null;
        });
        conv.cancel();
      });
    } catch (e) {
      callErr = e instanceof Error ? e : new Error(String(e));
    }
    if (!callErr) {
      throw new Error(`Should've gotten an error while cancelling`);
    }
    console.log(`Immediate cancellation: `, callErr.stack);
    assertEqual(!!callErr, true, "got error since we cancelled the convo");
    assertEqual(
      callErr.message,
      RequestError.fromInternalCode(InternalCode.ConversationCancelled).message,
      "has the proper error message",
    );
  }

  {
    let callErr: Error | undefined;
    try {
      await client.call(messages.TestDoubleTwice, { number: 4 }, (conv) => {
        conv.onRequest(messages.TestDouble, async (params) => {
          await new Promise((resolve, reject) => {
            setTimeout(
              () => reject(new Error("TestDouble should not fail this way...")),
              1000,
            );
          });
          return null;
        });
        setTimeout(() => {
          conv.cancel();
        }, 400);
      });
    } catch (e) {
      callErr = e instanceof Error ? e : new Error(String(e));
    }
    if (!callErr) {
      throw new Error(
        `Should've gotten an error while doing delayed cancellation`,
      );
    }
    console.log(`Delayed cancellation: `, callErr.stack);
    assertEqual(!!callErr, true, "got error since we cancelled the convo");
    assertEqual(
      callErr.message,
      RequestError.fromInternalCode(InternalCode.ConversationCancelled).message,
      "has the proper error message",
    );
  }

  // cancelling while the socket is still connecting
  const schedulers: { [name: string]: (f: () => void) => void } = {
    microtask: queueMicrotask,
    immediate: setImmediate,
  };
  for (const name of Object.keys(schedulers)) {
    let callErr: Error | undefined;
    const call = client
      .call(messages.VersionGet, {}, (conv) => {
        schedulers[name](() => conv.cancel());
      })
      .then(
        () => "resolved",
        (e) => {
          callErr = e instanceof Error ? e : new Error(String(e));
          return "rejected";
        },
      );
    let stuckTimer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([
      call,
      new Promise<string>((resolve) => {
        stuckTimer = setTimeout(() => resolve("stuck"), 1500);
      }),
    ]);
    clearTimeout(stuckTimer);
    console.log(`Cancel in a ${name}: ${outcome}`);
    assertEqual(
      outcome,
      "rejected",
      `call cancelled in a ${name} was rejected`,
    );
    assertEqual(
      callErr!.message,
      RequestError.fromInternalCode(InternalCode.ConversationCancelled).message,
      "has the proper error message",
    );
  }

  s.cancel();
  await s.promise();
}

async function testNaive() {
  console.log(`Running naive tests...`);
  let s = new Instance(butlerOpts());

  const client = new Client(await s.getEndpoint());

  const versionResult = await client.call(messages.VersionGet, {});
  console.log(`<-- Version.Get: ${JSON.stringify(versionResult)}`);

  const input = 256;

  let numProgress = 0;
  let lastProgress = 0;
  let inOrder = true;
  const dtres = await client.call(
    messages.TestDoubleTwice,
    {
      number: input,
    },
    (conv) => {
      conv.onNotification(messages.Progress, async (progress) => {
        console.log(`<(._.)> ${JSON.stringify(progress)}`);
        numProgress++;
        if (progress.progress > lastProgress) {
          console.log(`Getting progress in-order so far...`);
        } else {
          inOrder = false;
        }
      });
      conv.onRequest(messages.TestDouble, async ({ number }) => {
        return { number: number * 2 };
      });
    },
  );

  assertEqual(dtres.number, input * 4, "number was doubled twice");
  assertEqual(numProgress, 3, "received 3 progress notifications");
  assertEqual(inOrder, true, "received progress notifications in order");

  s.cancel();
  await s.promise();
}

function assertEqual(actual: any, expected: any, msg: string) {
  if (actual != expected) {
    throw new Error(`${msg}: expected ${expected}, got ${actual}`);
  }
}

process.on("unhandledRejection", (e) => {
  console.error(`Unhandled rejection: ${e}`);
  process.exit(1);
});

main().catch((e) => {
  console.error(`Error in main: `);
  console.error(e.stack);
  process.exit(1);
});
