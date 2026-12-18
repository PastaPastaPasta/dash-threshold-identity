# dash-threshold-identity

Run a Dash Platform identity as a **t-of-n multisig** with no one ever holding its keys.

The identity's keys are ordinary BLS12-381 keys as far as Platform is concerned. Behind each one is a group of people. They create the key together in a key ceremony (a distributed key generation, DKG). Afterwards each of them holds a share, and any *t* of them can sign while fewer cannot. The full private key is never assembled anywhere, not even during the ceremony.

Everything is derived from each member's **BIP39 seed phrase**: the member's message-signing and encryption keys, their key-ceremony secrets, their Core funding address and asset-lock keys. Nothing random is generated, and nothing secret is written to disk. A member who loses their laptop recovers their share from their seed phrase plus the room's public message log.

- `dti`: a command-line tool. Each member runs it on their own machine.
- `dti ui`: the same features in a local web UI, served on 127.0.0.1 only.
- `relay/`: a small Cloudflare Worker that acts as a mailbox for the group's signed messages. It is optional and untrusted: rooms also work by passing JSON bundles around (`dti room export` / `import`), and `dti relay serve` runs the same mailbox anywhere with Node.

Proven end to end on testnet; see [docs/TESTNET_E2E.md](docs/TESTNET_E2E.md). The hosted testnet app is described in [docs/HOSTED.md](docs/HOSTED.md). Platform support and mainnet readiness are reviewed in [docs/PLATFORM_REVIEW.md](docs/PLATFORM_REVIEW.md). The protocol is specified in [docs/PROTOCOL.md](docs/PROTOCOL.md).

## Install

Node 22 or newer.

```sh
git clone https://github.com/PastaPastaPasta/dash-threshold-identity
cd dash-threshold-identity && npm ci
alias dti="$PWD/bin/dti.mjs"
```

Each member uses **their own** seed phrase, ideally a fresh one used for nothing else. `dti` reads it from `--mnemonic-file FILE` (recommended), from `DTI_MNEMONIC`, or from a hidden prompt. An optional BIP39 passphrase comes from `--passphrase-file` or `DTI_PASSPHRASE`.

## A group from start to finish

```sh
# One member creates the room and shares the room id and relay URL with the others.
dti room create --label "Example foundation" --name alice --relay https://relay.example.org
dti room join ROOM --name bob --relay https://relay.example.org        # every other member

dti status    # check the names and compare the group fingerprint with everyone on a trusted call

# The organizer proposes the ceremony: who, how many signatures, which keys.
dti ceremony propose --network testnet --threshold 3 --label "Example foundation keys"
dti ceremony run      # every member: shows the roster, asks to accept, then runs the DKG

# A funder (any member) locks DASH from their seed-derived Core address and proposes the identity.
dti fund address --network testnet
dti identity create --duffs 150000000
dti approve PROPOSAL  # any three members: rebuilds, decodes and checks it, then signs a share
dti execute PROPOSAL  # the funder: combines the shares, signs the asset-lock proof, broadcasts

# From then on, anything the identity does is a proposal that t members sign.
dti propose contract-create --schema examples/notes-v1.json
dti propose contract-update --contract ID --schema examples/notes-v2.json
dti propose document --contract ID --type note --action create --data '{"message":"hi"}'
dti propose dpns-name --label alice     # the username alice.dash, as two proposals (see "Usernames")
dti propose transfer --to IDENTITY --amount 1000000000
dti propose withdraw --to-address yAddress --amount 5000000000
dti propose update-identity --add CEREMONY/master,CEREMONY/critical --disable 0,1
dti approve PROPOSAL; dti execute PROPOSAL
```

Before signing, `dti approve` (and the UI's **Review and sign**) refuses unless **all** of these hold:

- the transition rebuilt independently from the proposal's stated intent is byte-for-byte the one proposed;
- the decoded transition is shown to the signer;
- every key involved is the group key the ceremony produced;
- the signing key has the purpose and security level Platform requires for that transition;
- on Platform, the key is the identity's and is enabled, and the nonce and revision are current (offline review only with `--offline`);
- the ids and withdrawal address the proposal shows are the ones in the bytes.

When a proposal puts keys under a group's control (identity create, adding keys), the review lists that group's members and threshold. Signing then needs `--accept-new-keys` (or the UI's review dialog), so nobody can slip in a key held by a group they control.

### Contract groups and contract plans

A contract joins contract groups only in the create that registers it. `contract-create` can register a group, owned by the identity alone with no admins, and can join groups the identity owns or administers:

```sh
dti propose contract-create --schema app.json --group-name Yappr --group-description "…" --join-group new
dti propose contract-create --schema social.json --join-group GROUP_ID
```

`new` is the group the same create registers; its id is `sha256d("contract_group" ‖ owner ‖ identity nonce as u64 big-endian)`, so it is fixed by the identity and the nonce the create uses. The review lists the group registered (id, name, description, sole owner, no admins) and every group joined, and approving needs `--accept-contract-groups` (the UI shows the same list above **Sign with my share**). Online review also checks that a registered group does not exist yet and that every joined group exists and lets the identity add to it.

A registration planned elsewhere can be reproduced exactly from a **contract plan** file:

```json
{
  "type": "contract-create",
  "network": "testnet",
  "ownerId": "<identity id>",
  "identityNonce": "7",
  "protocolVersion": 15,
  "contract": { "config": { }, "documentSchemas": { } },
  "contractGroup": { "name": "Yappr", "description": "…" },
  "contractGroupMemberships": [{ "contractGroupId": "<base58>", "member": "contract" }],
  "expected": { "contractId": "<base58>", "groupId": "<base58>", "signableSha256": "<hex>" }
}
```

`name` (a label) and `source` (`{"file", "sha256"}`, where the contract came from) are optional and informational; they become the proposal's note when no `--note` is given. `contractGroup` and `expected.groupId` go together, only on the create that registers the group. `member` is `"contract"`, `{"documentType": NAME}` or `{"token": POSITION}`. `expected.signableSha256` (optional) is the SHA-256 of the transition's signable bytes, which leave out the signing key id and the signature, so it does not depend on which key signs; it does depend on the fee increase, so a plan cannot be combined with `--fee-increase`. `dti propose contract-create --plan FILE` (or pasting the plan into the UI's contract field) refuses the plan unless it is for the identity's network and owner, its `identityNonce` is the identity's next nonce, its protocol is the one the network runs, and the rebuilt contract id, group id and signable hash equal `expected`. Signers can check a proposal against the same file with `dti review PROPOSAL --plan FILE` or `dti approve PROPOSAL --plan FILE`; the UI's review shows the signable hash to compare by eye.

### Usernames

`dti propose dpns-name --label NAME` (the UI's **New proposal → Register a username**) registers `NAME.dash` in Platform's name service (DPNS) for the identity. `--check` (the UI's **Check this name**) only reports what it would take.

```sh
dti propose dpns-name --label Alice --check   # valid? free? contested? what it costs; proposes nothing
dti propose dpns-name --label Alice           # two proposals: step 1 (preorder) and step 2 (domain)
dti approve STEP1; dti approve STEP2          # enough members sign both
dti execute STEP1                             # broadcasts the preorder, then step 2 after it
```

- **One name, many spellings.** A name is 3 to 63 letters, digits and single hyphens. Platform stores and looks it up lowercase with `o` read as `0` and `i` and `l` as `1`, so `Alice.dash` is stored as `a11ce.dash` and nobody else can register `alice`, `ALICE` or `a1ice`. The proposal shows both spellings.
- **Two steps.** Platform registers a name by a `preorder` document, which commits the identity to the name without showing it, and then the `domain` document, which names it and points it at the identity. Both are proposed at once, with consecutive DPNS contract nonces, and each is rebuilt from the name alone at review. On the DPNS contract mainnet and testnet run (v3, protocol 15) the preorder holds `sha256d(stored name)` and `sha256d(identity id ‖ stored name)`. There is no salt and nothing secret to keep between the steps: step 2 is linked to step 1 by the identity and the name, a copy of the preorder by anyone else is not valid for them, and a later preorder of the same name loses to the earlier one.
- **Not stuck halfway.** A preorder expires an hour after it lands. So the preorder is broadcast only once step 2 has its signatures, and executing step 1 sends step 2 straight after it. If step 2 fails anyway, execute it again while the preorder lives, or propose the name again: a preorder with at least ten minutes left is reused and only step 2 is proposed; otherwise wait for it to expire.
- **Contested names.** A stored name of 3 to 19 characters made only of `a-z`, `0`, `1` and `-` (for example `yappr`) is contested. Step 2 then does not register it: it enters the identity in a contest that masternodes vote on (about two weeks on Mainnet, 90 minutes on test networks), and the identity owns the name only if it wins. Step 2 pays the contest's fund, 0.1 DASH while the contest has fewer than 250 contenders, which is not returned. The check, the proposal and the review all say this, and the proposal states the most it pays.
- **Checks before proposing and before each broadcast:** the name is valid and free (not registered, not tombstoned, not already contested by this identity); no other identity holds an earlier preorder of it; a contest for it is not locked and still takes new entries (the first week of the two on Mainnet, the first 45 minutes of 90 on test networks); the identity's balance covers the fees and the fund; the network's DPNS contract is the one this tool builds for; and the signing key is a CRITICAL or HIGH authentication key (the default is HIGH, key 2). Step 1 is also held back if step 2 could no longer follow it.

Measured on testnet: a preorder costs about 0.00016 DASH and a domain about 0.0005 to 0.0008 DASH in fees.

The default ceremony makes four keys: MASTER (key 0, identity updates), CRITICAL (1, contracts), HIGH (2, documents) and TRANSFER (3, credit transfers and withdrawals). Pass `--keys FILE` for other layouts, such as a rotation ceremony with new key ids (see `examples/rotation-keys.json`).

### Changing members

Run a new ceremony with the new member set and new key ids. Then, with a MASTER-signed `update-identity`, add the new keys and disable the old ones in one transition. Members removed from the group keep their old shares, but those shares only work for disabled keys.

### The web UI

```sh
dti ui --mnemonic-file seed.txt     # prints http://127.0.0.1:8770/#token=...
```

It covers rooms and bundles, fingerprints, ceremonies (including a new one for a key rotation), funding and top-ups, proposals with the decoded transition, signing, rejecting and broadcasting. It binds to 127.0.0.1, checks the Host header, and requires the per-run token in the printed URL. The seed phrase stays in the `dti` process.

### The hosted app

`web/` builds the same UI into a page that runs entirely in the browser, with the relay on the same origin, deployed at https://multisig.dashhq.org. It works on Testnet, devnets and a Local dashmate network; Mainnet writes are on (signed off 2026-11-23), behind a typed confirmation before every spend or signature. The seed phrase stays in the tab's memory. See [docs/HOSTED.md](docs/HOSTED.md) for how it reuses `src/`, the network checks and the risks of serving it from a public domain.

The build is reproducible. Every served file except `index.html` is listed with its SHA-256 in `build-manifest.txt`; `index.html` carries that manifest's hash (the bundle hash, shown on the page), so the hash of `index.html` covers the whole site. Page hash of this commit: `565908fda4342c483b514a8c4359ae4b70e993d778d23dfcd4f15ff127aba433`. To check that the live site serves exactly this source, see [docs/VERIFY.md](docs/VERIFY.md). What a mainnet build would need is in [docs/MAINNET-SIGNOFF.md](docs/MAINNET-SIGNOFF.md).

## The relay

```sh
cd relay && npx wrangler deploy     # Cloudflare Worker + one SQLite Durable Object per room
dti relay serve --port 8787 --dir ./relay-data   # or the same API on any machine with Node
```

The relay only stores and returns messages. It refuses messages whose signature does not check out or that name another room. It also refuses anything but a join from keys that are neither the room's creator nor named in one of its ceremonies. It cannot forge, alter or read secret messages; key shares travel encrypted to their recipient. A dishonest relay can only withhold messages, which stalls a ceremony or proposal but cannot break it. A room accepts at most 256 joins. The hosted relay also allows at most 16 joins per room from one network (an IPv4 address or an IPv6 /64), 600 reads and 60 posts a minute, and 10 new rooms a minute; `dti relay serve --limits` turns on the same limits, which are off by default because a relay behind a proxy sees every client as one address. Members who have already joined are unaffected by a full room, but newcomers then need a new room.

## Development

```sh
npm test                              # unit tests: DKG, signing, refusals, builders, review, relay
node scripts/testnet-refusals.mjs DIR CONTRACT   # live refusal checks against testnet
RECIPIENT=ID SEEDS=DIR node scripts/e2e/flows.mjs    # every hosted-page flow, four browser profiles (npm i --no-save playwright)
SEEDS=DIR node scripts/e2e/mainnet.mjs               # Mainnet up to the point where DASH would move, with empty phrases
npm run relay:dev                     # the Worker locally under workerd
```
