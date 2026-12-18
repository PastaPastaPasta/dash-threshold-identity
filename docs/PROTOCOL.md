# Protocol (`dti/1`)

## Keys from the seed phrase

Each member has a BIP39 mnemonic and an optional passphrase. `seed = BIP39-seed(mnemonic, passphrase)` (64 bytes).
Everything else is derived from it, with no randomness:

```
kdf(label, parts…, L) = HKDF-SHA256(ikm = seed, salt = "dash-threshold-identity/v1",
                                    info = lp(label) ‖ lp(part₁) ‖ …, L)
lp(x) = u32be(len(x)) ‖ x                 (numbers are encoded as u32be first)
scalar(label, parts…) = first nonzero  OS2IP(kdf(label, parts…, counter, 64)) mod r,  counter = 0, 1, …
```

| Secret | Derivation |
|---|---|
| Message-signing key (Ed25519) | `kdf("auth/ed25519")` |
| Transport key (X25519) | `kdf("transport/x25519")` |
| DKG polynomial coefficient *k* for ceremony *cid*, slot *s* | `scalar("dkg/coefficient", cid, s, k)` |
| Schnorr nonce for the proof of knowledge | `scalar("nonce/pok", cid, s, index, a₀)` |
| Document-create entropy | `kdf("document/entropy", contractId, nonce, type, properties)` |
| Core funding address | BIP32 `m/44'/coin'/17492'/0/0` (coin 5 mainnet, 1 testnet) |
| Asset-lock credit key, identity registration *i* | BIP32 `m/44'/coin'/17492'/1'/i'` |
| Asset-lock credit key, top-up *i* | BIP32 `m/44'/coin'/17492'/2'/i'` |

The Core keys use their own account (17492'), not the standard wallet paths. That way, a seed that is also used in a wallet never shares an asset-lock key with that wallet's own identity funding.

A member's fingerprint is `SHA-256("dti-fingerprint|authPub|transportPub")`, taking the first 16 bytes in 8 groups.

The group fingerprint takes the first 10 bytes of SHA-256 over canonical JSON `["dti-group-fingerprint/v1", room, roster]`, displayed as five groups of four uppercase hex digits. The roster consists of `[fingerprint, name]` pairs sorted by fingerprint, using the formatted personal fingerprints above. Everyone sees the same code regardless of join order. Members uses the current room roster. Group keys uses the participants and keys in the proposed ceremony, which may be a subset.

Before accepting, check that the list contains exactly the people you expect. Compare the entire group code with everyone on a trusted call or in person. If it differs, stop and compare the individual rows. Check the signing threshold and key layout separately.

Because the DKG polynomial depends on the ceremony id, and the ceremony id hashes the whole roster with its indices, a member never reuses a polynomial across different rosters. Re-running the same ceremony gives the same bytes, which is harmless. So a share never has to be stored: it is recomputed from the seed and the ceremony's public messages.

## Messages

Every message is a signed envelope:

```
{ v: 1, room, type, from: authPub, at, body, sig }
sig = Ed25519(authSecret, "dti/1|envelope|" ‖ canonical-json({v, room, type, from, at, body}))
id  = SHA-256(canonical-json(envelope))
```

Canonical JSON sorts keys, has no whitespace, and allows only safe integers. `at` must be an ISO-8601 UTC timestamp. A room is an append-only set of envelopes. The state is a deterministic function of that set, so the order messages arrive in does not matter. Every member who sees the same set computes the same state. Invalid signatures, wrong-room messages and malformed bodies are ignored.

| Type | Body | Notes |
|---|---|---|
| `hello` | `name, transportPub` | joins the room |
| `config` | the ceremony config, including its `room` | only from the config's organizer, and only in that room. `cid = SHA-256(canonical({ceremony: config}))` |
| `accept` | `cid` | every participant must accept before key generation starts |
| `dkg-commit` | `cid, digest` | `digest = SHA-256(canonical({reveal}))`. Before completion, a second, different commit fails the ceremony |
| `dkg-reveal` | `cid, reveal` | must match the commit. Honest clients reveal only after all *n* commits are visible |
| `dkg-complete` | `cid, reveals[n], transcript, keys{slot: groupPublicKey, publicSharesDigest}` | `reveals` lists the digest of the reveal used from each member |
| `dkg-complaint` | `cid, against, slot, reason, evidence{key, nonce}` | judged from the evidence (below) |
| `proposal` | `network, intent, unsigned, signable, requirements[{cid, slot}], derived, note` | |
| `approve` | `proposalId, shares{"cid/slot": {index, share}}` | |
| `reject` | `proposalId, reason` | |
| `broadcast` | `proposalId, result` | the executor's report. It counts only from a member of a required ceremony, and only once the proposal has enough valid shares |

## Key ceremony (joint-Feldman DKG with commit-then-reveal)

The ceremony config fixes the network, the threshold *t*, the members with indices 1..n and their keys, and the key slots (`slot, keyId, purpose, securityLevel`). For each slot, member *i*:

1. Derives `fᵢ(x) = aᵢ₀ + aᵢ₁x + … + aᵢ,ₜ₋₁xᵗ⁻¹` from its seed.
2. Builds its reveal:
   - the Feldman commitments `Cᵢₖ = aᵢₖ·G1`;
   - a Schnorr proof of knowledge of `aᵢ₀`, bound to (cid, slot, i);
   - for every *j ≠ i*, `fᵢ(j)` encrypted to *j* with ChaCha20-Poly1305. The key and nonce come from `HKDF(X25519(i, j), "dti/1/box", lp("dkg-share", cid, slot, i, j, pubᵢ, pubⱼ))`, so each key encrypts exactly one message. The receiver computes the context itself.
3. Commits to the hash of the reveal. Once all *n* commits are visible, it publishes the reveal. Committing first stops a member from choosing their polynomial after seeing everyone else's; the most a late member can do is abort.
4. Checks every other member's reveal: the proof of knowledge, the commitment count, and a nonzero top coefficient. It decrypts its own share from each and checks `fᵢ(j)·G1 = Σₖ Cᵢₖ·jᵏ`. Any failure produces a complaint.
5. Computes:
   - its share `sⱼ = Σᵢ fᵢ(j)`;
   - the group key `Y = Σᵢ Cᵢ₀`;
   - every member's public share `Yⱼ = Σᵢ Σₖ Cᵢₖ·jᵏ`.

   It checks that the joint polynomial has degree exactly *t−1*, then publishes `dkg-complete`. That message names the digest of the reveal it used from each member, plus a transcript digest over them.

The ceremony is complete only when all *n* completions agree with the transcript and keys a member computes locally. A relay that shows different members different messages causes a mismatch (the ceremony fails) or a stall. It cannot produce an agreed key.

**Once complete, a ceremony stays complete.** It is complete when all *n* members posted a completion naming the same list of reveal digests, and the keys computed from those exact reveals match. Each reveal is looked up by digest, so the check is linear and no search is involved. Complaints or extra commits and reveals posted afterwards are shown as warnings. They do not undo the keys. Reveals must have exactly the expected fields.

**Complaints carry evidence.** The complaint includes the one-message ChaCha20 key and nonce of the disputed share box. Revealing them exposes nothing else, because each key encrypts exactly one share. Every member then judges the complaint the same way:

- **proven**: the box decrypts but fails the Feldman check, so the sender is at fault;
- **false**: the box decrypts and passes, so the complaint is shown to be false and does not stop the ceremony;
- **unproven**: the box does not decrypt with the revealed key, and blame cannot be assigned.

A complaint is judged only if it names a real key slot and two different members. A box that decrypts to anything other than a valid scalar counts as proven. ChaCha20-Poly1305 decryption with a wrong key fails, so an accuser cannot frame an honest sender. They can, however, abort the ceremony with an unproven complaint.

No code path adds up secrets at x = 0, except a test that rebuilds a throwaway key to show the scheme equals plain BLS.

## Signing

Platform verifies BLS12-381 signatures in the IETF "basic" scheme: public keys in G1, signatures in G2, ciphersuite `BLS_SIG_BLS12381G2_XMD:SHA-256_SSWU_RO_NUL_`, over the raw signable bytes of the transition.

A share's signature is `σⱼ = sⱼ·H(m)`. Each share is checked against its public share with `e(σⱼ, g1) = e(H(m), Yⱼ)`. Any *t* valid shares interpolate to `σ = Σ λⱼ·σⱼ`, which is checked against `Y` before broadcast. BLS signing is deterministic, so a retry with the same bytes is a duplicate transaction. A retry needs new bytes, for example `userFeeIncrease`.

### Proposals

A proposal carries the **intent** (a small JSON description), the unsigned transition, and the bytes to sign. Each signer's client:

1. Checks the intent against a strict schema for its type, which refuses unknown or missing fields. It then rebuilds the transition from the intent with the pinned SDK and requires byte equality with `unsigned` and `signable`.
2. Decodes `unsigned` with the SDK and shows it.
3. Checks:
   - that the ids the proposal claims (`derived`) follow from the intent;
   - that a withdrawal's displayed address is the one in the output script;
   - the group keys and slots;
   - every requirement's network;
   - the purpose and security level the transition needs;
   - on Platform, that the signing key is the identity's, enabled and equal to the group key, and that nonces and revisions are current. If Platform cannot be reached, review fails unless the signer explicitly chose an offline review.
4. Lists every key the transition puts under a group's control (identity create, adding keys) with that ceremony's label, threshold and members. It flags a key if the signer is not a member of that ceremony, or if its roster differs from the group making the change. The signer must explicitly acknowledge this list (`--accept-new-keys`, or the UI's review dialog). This blocks a member from slipping in a key held by a group they control.
5. Lists every contract group a contract create registers (its derived id, name and description, and that the identity becomes its sole owner with no admins) and every group the contract joins. On Platform it checks that a registered group does not exist yet and that every joined group exists and has the identity as owner or admin. The signer must explicitly acknowledge this list (`--accept-contract-groups`, or the UI's review dialog). A signer holding the contract plan the registration was made from can also require the proposal to match it field for field, including the contract id, group id and SHA-256 of the signable bytes (`--plan FILE`).
6. Only then publishes its share.

Requirements are per ceremony and slot, so one proposal can need shares from several ceremonies. For example, a rotation needs the old MASTER plus proofs of possession for each new key. Anyone can combine and broadcast; for identity creation that is the funder, who also signs the asset-lock proof. Executors confirm the outcome with proved reads, not only the broadcast reply.

## Asset lock proofs

For a new registration or top-up the funder subscribes to Core transaction proofs through DAPI before broadcasting the asset lock. A matching InstantSend lock lets the funder proceed before mining. An instant proof includes the raw transaction, serialized ISLock and credit output index. Each signer rebuilds the transition and checks the transaction id, credit output and locked inputs. Platform verifies the quorum signature. All signers need a client that supports instant proofs.

If the ISLock is unavailable, the funder waits for Platform's chain-locked height to cover the transaction. If Platform rejects an expired or invalid lock signature, a ChainLock proof can use the same outpoint. Changing the proof changes the signed bytes, so registration requires fresh signatures on a replacement proposal. A top-up needs only the funder's signature and retries once.

## Trust and failure model

- **Custody.** No process ever holds a group secret. Fewer than *t* members learn nothing about it.
- **Authorization.** A signer signs only bytes it rebuilt from an intent it read. A malicious proposer can propose, but cannot get signatures for bytes other than the ones it describes.
- **Relay.** Untrusted. It sees all public messages, but key shares are encrypted end to end. It can withhold messages (a liveness problem), not forge or alter them. It accepts only correctly signed envelopes, at most 300 KB each, 500 per sender key and 5000 per room. Membership is pinned:

- the room's first message must be a `hello`, and its sender becomes the room's creator;
- ceremony configs are accepted only from the creator or from members named in an earlier config;
- every other message is accepted only from those members.

Anyone may post a `hello`, up to 256 per room. An outsider who knows the room id can use up that allowance, which only blocks new members from joining. Move to a new room if that happens.
- **Robustness.** None. A bad share aborts the ceremony. A proven complaint names the sender; an unproven one does not. The group then reruns the ceremony with a corrected roster. This suits small groups of known members.
- **Removed members** keep old shares. Rotation disables the old keys on chain, which is what revokes them.
- **Loss.** With *t* of *n*, losing *n−t+1* seed phrases loses the key. MASTER is what changes keys, so losing it freezes the identity's key set.
