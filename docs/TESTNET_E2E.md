# Testnet end-to-end run (2026-11-19)

Network: Dash testnet, Platform 5.0.3, protocol 14. Client: `@dashevo/evo-sdk` 5.0.3.

The main run used [`scripts/e2e-testnet.sh`](../scripts/e2e-testnet.sh) at commit `468ab61`, which has every functional fix in this PR. The commits after it change only the local Node relay, how much the UI re-renders, and which broadcast report the identity list trusts. The unit tests cover those changes, plus a browser run of the final UI (row 11).

Six seed phrases were generated for the run: five members plus one extra member who joins later and also funds a top-up. Every key below came from them. Each member ran as a separate process with its own seed file and home directory. They exchanged messages through this repo's Cloudflare Worker relay running under `wrangler dev` (workerd).

## Result: everything passed

- **Identity**: `GSv2XVR4yJguY1trogMTZCDNCvc56qc7KYw7cYwRgEQ6`. It ends at revision 1 with 8 BLS keys; keys 0–3 were disabled by the rotation. A proved read shows every on-chain key equal to its group key.
- **Contract**: `5m2isGBAXhPKdoL7tAMki3s1tM4pDX1jWVYso4oNbBj`. Owner is the identity above; version 3.
- Every executed proposal was confirmed by a proved read of the change it made: the identity's keys, the contract's version, the document, or the nonce. The broadcast reply alone was not taken as proof.

### Key ceremonies

| Ceremony | Members (index) | Keys (key id) |
|---|---|---|
| `f287f03f…` 3-of-5 | alice 1, bob 2, carol 3, dave 4, erin 5 | master 0, critical 1, high 2, transfer 3 |
| `564ebf1e…` rotation, 3-of-5 | alice 1, carol 2, dave 3, erin 4, frank 5 (bob removed) | master 4, critical 5, high 6, transfer 7 |

### Transitions, all signed by threshold keys

Signer numbers are member indices within the ceremony that owns the key.

| # | Transition | Signing key: signers | Proposed by | Broadcast by | Transition hash |
|---|---|---|---|---|---|
| 1 | Identity create from a 1.5 tDASH asset lock (four proofs of possession) | 0, 1, 2, 3: 2,3,5 | alice, the funder | alice | `43b44f31…a1e4` |
| 2 | Contract create (`note` v1) | critical 1: 1,3,4 | bob | erin | `29b12d65…29bf` |
| 3 | Contract update to v2 | critical 1: 2,4,5 | carol | alice | `4b42e4b3…2943` |
| 4 | Document create | high 2: 1,2,3 | dave | erin | `3e6fb711…0d95` |
| 5 | Document replace | high 2: 1,3,4 | erin | bob | `138f773d…2c17` |
| 6 | Document delete | high 2: 1,4,5 | bob | carol | `d24f61d1…d443` |
| 7 | Credit transfer, 1e9 credits | transfer 3: 2,3,4 | alice | erin | `952f1d0a…a3f2` |
| 8 | Credit withdrawal, 5e9 credits to a Core address | transfer 3: 1,2,5 | carol | dave | `cb139c80…c2e8` |
| 9 | **Rotation** in one transition: add keys 4–7, each with a proof of possession from the new group, and disable 0–3 | master 0: 1,3,4, plus 1,2,3 of the new group for each new key | dave | erin | `78f35de7…761b` |
| 10 | Contract update to v3, by the rotated group | critical 5: 1,4,5 (alice, erin, frank) | frank | carol | `ef2ab2d2…de32` |
| 11 | Document create, **entirely in the web UI** at the final commit (propose, sign, broadcast) | high 6: 1,2,4 | carol (UI) | carol (UI) | `ee7a06c2…15df` |

The approvals for rows 1 and 9 add keys, so they needed `--accept-new-keys`. Before that, the review listed each new key's ceremony, members and threshold.

**Funding.** Frank's seed-derived Core address funded a 0.1 tDASH top-up. A proved read showed the balance rise from 107,493,869,704 to 117,485,858,284 credits.

### Refusals (`scripts/testnet-refusals.mjs`, broadcast to testnet on purpose)

| Attempt | Platform's answer |
|---|---|
| Contract v4 signed with two CRITICAL shares interpolated | **20002** Invalid State Transition signature |
| Contract v4 signed with one share alone | **20002** |
| Contract v4 signed with three shares under a wrong index | **20002** |
| Contract v4 signed by the **disabled** pre-rotation CRITICAL key, with a *valid* 3-of-5 signature from bob (removed) and two others | **20006** Identity key 1 is disabled |
| A proposal whose bytes differ from its stated intent | refused at review: the bytes do not match the intent when rebuilt independently |

The contract stayed at version 3 after all of them. Each forged signature also failed the local verifier before the script broadcast it anyway.

### Across machines

On commit `f73f965`, three members on separate machines ran a 2-of-3 ceremony through the relay: a macOS laptop, a second macOS machine and a Linux VM. They then added that key to an identity with the group's MASTER and signed a document 2-of-3 with it. Both transitions were confirmed on chain. The two remote machines started with only their seed phrase and rebuilt their shares from the relay's message log.

The later commits change the completion message and the relay's membership rules, and the main run above covers both. They don't change how machines connect.

### Costs (measured as balance changes)

- Identity create: about 0.12e9 credits.
- Contract create or update for a one-type contract: about 12.0e9 credits each, since every update pays the registration fee again.
- Documents, transfers, withdrawals and identity updates: 0.01–0.1e9 credits each.

## Hosted testnet app (2026-11-21)

[`scripts/web-e2e.mjs`](../scripts/web-e2e.mjs) drove https://new-multisig.dashhq.org (the build in [HOSTED.md](HOSTED.md)) with three separate Chromium profiles, one per member, each holding only its own seed phrase in page memory. Alice and Bob used 1440×900 windows; Carol used a 390×844 phone viewport. All messages went through the relay on the same origin.

| Step | Who | Result |
|---|---|---|
| Room `030e24c1…`, joins | alice creates; bob, carol join | 3 members, fingerprints shown |
| Key ceremony `08b19842…`, 2-of-3, four keys | alice proposes; all accept and run the DKG | complete in about 10 s |
| Asset lock, 0.5 tDASH from alice's seed-derived address | alice's page builds, signs and broadcasts it through Insight | tx `5e872c36…099a`, chain-locked at 1595997 |
| Identity create, four proofs of possession | bob and carol review and sign; alice combines, signs the asset-lock proof and broadcasts | identity `9EFgF9HEz73m3TA57MRXwtBDBM5htfTKBj1tRbWFwrVm` |
| Credit transfer, 1e8 credits to `GSv2XVR4…EQ6` | bob proposes; carol and alice sign with the TRANSFER key; carol broadcasts | executed, nonce 1 |

The page's proved read shows the four on-chain keys equal to the group keys. A separate Node process confirmed the identity's four BLS keys, nonce 1 and a balance 103,516,000 credits lower after the transfer (1e8 plus the fee). No page errors and no CSP violations from the app occurred; the one blocked script was Cloudflare's zone-injected analytics beacon, which the Worker now prevents with `Cache-Control: no-transform`.

### Returning the burned test funds (2026-11-22)

The three phrases used above were exposed in an early screenshot, so they are treated as burned. Their remaining tDASH went back to the faucet's testnet deposit address `yPrynRN6ViX2rCcRL5SoSi8ntcWgdHSEaS`:

- The two asset locks from aborted runs (`bd95d87c…`, `7ca4741f…`, 0.5 tDASH each) cannot be spent on Core. They topped up the group identity, using the seed-derived registration key that their credit outputs pay.
- A 2-of-3 credit withdrawal (bob and carol, TRANSFER key) then sent 149e9 credits to the faucet address: asset-unlock transaction `f55cca46…`, 1.4899981 tDASH.
- Alice's funding address had 0.49997 tDASH left; transaction `e1f144e2…` sent 0.49996 tDASH to the same address.

The identity keeps about 0.75e9 credits, below what a further withdrawal and its fee need.

## Earlier runs

The same steps ran three earlier times that day on earlier commits of this branch. Each run turned up fixes, which are now in this PR:

- **Document id:** the SDK reports a different id before the create transition is built; the tool now reads it from the built batch.
- **Snapshot replies:** some transitions return an affected-state snapshot instead of an execution proof; they are now confirmed by proved reads.
- **Stale local state:** some commands acted on a stale local log; proposal and identity commands now sync first.
- **Hardening from code review:**
  - strict intent schemas;
  - completions that name their reveals;
  - complaints judged on evidence;
  - membership-pinned relay rooms;
  - safer asset-lock handling.

## Contract groups (2026-12-18)

Network: Dash testnet, protocol 15. Client: `@dashevo/evo-sdk` 5.1.0. Relay: https://multisig.dashhq.org. Three members (alice, bob, carol), each a separate CLI process with its own seed and home directory.

The two creates were contract plans written with Yappr's own builder (`buildCreate` in Yappr's `scripts/register-app-connect-contracts.mjs`, evo-sdk 5.1.2), for Yappr's `yappr-app-contract.json` (the anchor) and `yappr-social-contract-v21.json` (18,547 bytes unsigned, with a moderation config). For the same owner, nonce, protocol and contract file, the signable bytes dti builds equal Yappr's, and so do the whole unsigned bytes when both use the same signing key id (the key id and the signature are the only fields outside the signable bytes).

| Step | Result |
|---|---|
| Room `2d75cca9886013885f51d3d2ad21a02d`, 2-of-3 ceremony `0d69281f…` | keys 0–3 (master, critical, high, transfer) |
| Identity create, 15 tDASH lock, signed by bob and carol | `2oYXBQz2JeWWzfWz8W4m8DjnEoBcfS3jR6znqtZSMe8e` |
| `propose contract-create --plan plan-social.json` before the anchor | refused: the plan was made for identity nonce 2, but the identity's next nonce is 1 |
| Anchor, `--plan plan-app.json`: registers group "Yappr" and joins it (nonce 1) | `approve` without `--accept-contract-groups` refused; `review --plan plan-social.json` listed every mismatch; alice and carol approved with `--plan plan-app.json`; st `5172d679…1334` |
| Social v21, `--plan plan-social.json`: joins the group (nonce 2) | bob and alice approved with the plan; st `317d04fe…f8eb` |

Proved reads afterwards (height 810554):

- group `FRQmaBiY9TXU6BW3gGiqLSSUEpVSzFYLQNKoAm6Dxemr`: owner `2oYXBQz2…Me8e`, no admins, name "Yappr" and the planned description;
- contracts `GdBTh4WUktp5cN4fnWdCB7Yb6nvhtzDNvejQvu2zafc1` (anchor) and `FU81iJeJhkfT7hhbHhvMWMeE7AvBbFPLMDozmGKj1WRS` (social): both owned by the identity, both members of the group as whole contracts, and the group's member list holds both;
- identity nonce 2.

In a local `wrangler dev` build of the hosted page, a plan pasted into the contract field with a wrong `expected.signableSha256` was refused with both hashes shown, and the correct plan was proposed and showed the group it joins.

### The full Yappr set from the same identity

Yappr's `register-app-connect-contracts.mjs --plan --export-proposals` wrote the six contract plans of its release set for this identity, starting at its next nonce (3), with `--interim notYetUsable --election-windows 1800,1800 --election-delay 300 --challenge-cool-down 1209600`. All six were proposed with `--plan`, approved 2-of-3 with `--plan` and `--accept-contract-groups`, and broadcast in order, a different member proposing each:

| Nonce | Plan | Contract | Transition hash |
|---|---|---|---|
| 3 | `app`: registers group `H7JU9YfV2dTZiAP19QBFipvZBzdsowsvUgemfcnkjpx8` and joins it | `5dj8QvqL37UvM4K4K2GLfE7uSMZREPDYVjP4Dq1FnYMS` | `90f70a6a…fbb8` |
| 4 | `social` (v21, 18,546 bytes unsigned) | `HgzdGUZJXGbGNYaoCoCo1R7UJtwPaxUmFKb2w4aM8iW5` | `2672b90b…06fa` |
| 5 | `blocks` | `DKePEqY5VizCr2RPCVoiXyAz3nJVPZ3nFUMzmy7hcRTS` | `6e33b875…b2cd` |
| 6 | `dmV5` | `8CzjJcgjDieaoU2jCLiwrixNMC81BwMPYix4vru8aPQK` | `876edd99…cff5` |
| 7 | `pollr` | `2iVY4XNcf5kFhTjfPhERZRHWJEU5sokvFGFcSZYsVY5K` | `979c4eee…e623` |
| 8 | `passkeyVault` | `9AHV5hjiipcpPn2A2hXFQKZmsnqTPxzLuDTMix9apBCV` | `1cb6be5e…31b6` |

Every contract id, the group id and every signable SHA-256 equalled the plan's `expected`. Proved reads at height 810597: the group is owned by the identity with no admins, each of the six contracts is owned by the identity and is a whole-contract member of the group, the group's member list holds all six, and the identity nonce is 8. The six creates cost 160.97e9 credits (Yappr's estimate: 162.49e9).

## Usernames (2026-12-18)

Network: Dash testnet, protocol 15, DPNS contract v3. Client: `@dashevo/evo-sdk` 5.1.0, CLI. The same 2-of-3 rehearsal group and identity `2oYXBQz2JeWWzfWz8W4m8DjnEoBcfS3jR6znqtZSMe8e` as above, signing with the HIGH key (2). Each name was proposed with one `dti propose dpns-name --label NAME`, both steps were approved by two members, and one `dti execute` of step 1 was meant to send both.

| Name | Step | DPNS nonce | Document | Transition hash |
|---|---|---|---|---|
| `DTI-Rehearsal-20261218.dash` (stored `dt1-rehearsa1-20261218.dash`, not contested) | preorder | 1 | `8qgZHNGjUY4oygNciofJKhQLX6f8jqPU8ptxELYubLfo` | `93c55a91…9fb0` |
| | domain | 2 | `5svMvFE2EpbHSV7QqZxtTnwDED5urhPwzwvTqcxmkNF4` | `d1e0b9e4…ef7b` |
| `dti-rehearsal-a.dash` (stored `dt1-rehearsa1-a.dash`, contested) | preorder | 3 | `AcDwaADetx6Q9tShUsdxSAQkrDBJjk2yGMkT1256h7KU` | `dc38f64f…5ea0` |
| | domain, fund 10,000,000,000 credits | 4 | `D81188RyZzF98D38siBzzayepQk6i9Ssf1C8BFr94ABz` | `f85eaaea…b99e` |
| `DTI-Final-20261218.dash` (stored `dt1-f1na1-20261218.dash`, not contested), with the merged build | preorder | 5 | `GaRJuAi9UJZ86pmj2XeRa27ZbdiTh6NaZVxfrn5XPfY1` | `6a2152cf…3243` |
| | domain | 6 | `2NhCpe7AZ1rWjLaTzHTyhQ2Lk17iuUFRYPmqg9CBHwbQ` | `93527c42…f2b8` |

Proved reads:

- `DTI-Rehearsal-20261218.dash`: the `domain` document, read by id with a proof at height 810890, has `$ownerId` and `records.identity` equal to the identity, `label` as typed and `normalizedLabel` `dt1-rehearsa1-20261218`. The name resolves to the identity in either spelling, the identity's proved name list holds it, and the preorder is gone (the domain create used it up).
- `DTI-Final-20261218.dash`: one `dti execute` of step 1 sent both steps in 20 seconds. The `domain` document, read by id with a proof at height 810972, has `$ownerId` and `records.identity` equal to the identity, and the identity's proved name list holds both names.
- `dti-rehearsal-a.dash`: the proved vote state of the contest on `parentNameAndLabel` `["dash", "dt1-rehearsa1-a"]` at height 810954 lists the identity as the only contender, with no winner yet. The name does not resolve, and no `domain` document exists until the vote ends. The identity's balance fell by 10,094,034,790 credits for the two steps: the 0.1 DASH fund and about 94 million credits of fees.

A later `--check` of `dti-rehearsal-a` reported the running contest as Platform keeps it: one contender, the vote ending in 56 minutes and new entries taken for another 11.

Refusals seen on the way, each before anything was sent: `yappr` (already registered to another identity), `bad--name` (not a valid name), `--signer transfer` (not a CRITICAL or HIGH authentication key), executing step 1 while step 2 lacked signatures, executing step 2 with no preorder on chain, and proposing `dti-rehearsal-a` again after entering its contest.

What went wrong and was fixed:

- The first preorder's broadcast ran into a result wait that timed out (testnet took 11 minutes to produce the next block), and it was recorded as failed although it landed. That led to the settle-by-proved-read change in `execute`; executing step 1 again then reported the preorder as already on chain and sent step 2.
- The lookup of the identity's own preorder used a hex string for the `nameHash` filter, which the SDK accepts and matches nothing with. It now lists the identity's preorders and compares the hash itself.
- Step 2 of the contested name was first held back for "one more block", which a quiet chain only produces when a transaction arrives. The domain create is itself that transaction, so the wait is gone.
