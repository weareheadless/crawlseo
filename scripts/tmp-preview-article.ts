import { loadEnvConfig } from "@next/env";
loadEnvConfig(process.cwd());
import { createWixBlogDraftForDraft } from "../lib/delivery/wix-blog";
(async () => {
  const result = await createWixBlogDraftForDraft("cmwfgc47f05r5oyt7m4dn5r80");
  console.log(JSON.stringify(result, null, 1));
})().catch((error) => { console.error(error); process.exit(1); });
