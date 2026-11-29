# WI-0077 branch review

Review of the local branches of the sdlc repository and the decision for each. The table lists exactly
the local branches (`git for-each-ref refs/heads`) that existed immediately before the first deletion.

- Snapshot taken: 2026-11-29T01:31:21Z, in the WI-0077 worktree, immediately before the first deletion.
- origin/master: `f576cb892498eff840f9323968dbc8aca987260b` (remote-tracking ref as it was; nothing was fetched).
- origin/main: `a4541fcb9caf1934df6ce7d24a5ecc231f53d2ad` (remote-tracking ref as it was; nothing was fetched).
- Local master: `64e131fd0b2b646172fd9d566490ce23338c4a0b` (not published; containment in it does not make a branch deletable).

Rule: a branch is deleted only when its tip is contained in origin/master or origin/main
(`git merge-base --is-ancestor <tip> <ref>` exits 0) and it is not master, main, or checked out in a
worktree (`git worktree list --porcelain`). Every other branch is kept unchanged. Deletions use
`git branch -d` only, never a forced deletion.

Result: 51 branches reviewed, 15 deleted, 36 kept.

A deleted branch can be recreated with `git branch <name> <tip>`; every deleted tip is reachable from
origin/master or origin/main.

| Branch | Tip commit | In origin/master | In origin/main | In local master | Decision | Reason |
| --- | --- | --- | --- | --- | --- | --- |
| WI-0024-branch-aware-work-item-delivery | `f0635ad558386787524a7b9019b58db998182d76` | no | no | no | kept | Tip not contained in origin/master or origin/main: the branch has unpublished work and is kept as reference. |
| WI-0024-branch-aware-work-item-delivery-current | `8e9d1ede200d25427d8f3bef312c22bf1b1cd59f` | yes | yes | yes | deleted | Tip contained in origin/master and origin/main; not a primary branch and not checked out in a worktree. |
| WI-0025-prefixed-requirement-identifiers | `2dae0f04574a51593fedc866353561ca86b6c26e` | yes | yes | yes | deleted | Tip contained in origin/master and origin/main; not a primary branch and not checked out in a worktree. |
| WI-0026-repository-unique-identifiers | `a81ca75004a00aad2b7dafc3f33905a72a9d3386` | yes | yes | yes | deleted | Tip contained in origin/master and origin/main; not a primary branch and not checked out in a worktree. |
| WI-0027-configured-schema-resolution-and-hooks | `40652539545c44f1566ec8d15c121b97882c012d` | yes | yes | yes | deleted | Tip contained in origin/master and origin/main; not a primary branch and not checked out in a worktree. |
| WI-0028-migrate-work-item-up | `c709ae1b5720a874f98534c994375073151181bc` | yes | yes | yes | deleted | Tip contained in origin/master and origin/main; not a primary branch and not checked out in a worktree. |
| WI-0029-migration-context-enumeration | `d201e4023b2b249cfe08d697d1fe4173d7b38408` | yes | yes | yes | deleted | Tip contained in origin/master and origin/main; not a primary branch and not checked out in a worktree. |
| WI-0031-git-hook-dispatcher | `764b69fe718d69b19aece45c9540a38c7ae20503` | yes | yes | yes | deleted | Tip contained in origin/master and origin/main; not a primary branch and not checked out in a worktree. |
| WI-0032-hook-delivery-tests | `ce714b5b04c62b46f460ac803c0657067e575b8e` | yes | yes | yes | deleted | Tip contained in origin/master and origin/main; not a primary branch and not checked out in a worktree. |
| WI-0033-dynamic-command-help | `ea972b5e4a330d20522d90b639ff44f9053ba3ab` | yes | yes | yes | deleted | Tip contained in origin/master and origin/main; not a primary branch and not checked out in a worktree. |
| WI-0034-task-lifecycle-status | `ad9837aab53c31cec4761d825dc01a077d7b5c1c` | yes | yes | yes | deleted | Tip contained in origin/master and origin/main; not a primary branch and not checked out in a worktree. |
| WI-0035-git-repository-root | `ba69568cf158b3ab5fd42daa8e2fdcfeab88b516` | yes | yes | yes | deleted | Tip contained in origin/master and origin/main; not a primary branch and not checked out in a worktree. |
| WI-0036-declarative-collection-listing | `59c3c27db9b4dc36fa9073a7cb3ba5c0debd6c22` | yes | yes | yes | deleted | Tip contained in origin/master and origin/main; not a primary branch and not checked out in a worktree. |
| WI-0037-task-lifecycle-invariants | `7f8a01b272294ba86f899fc1796b976695087d6c` | yes | yes | yes | deleted | Tip contained in origin/master and origin/main; not a primary branch and not checked out in a worktree. |
| WI-0038-dependency-graph-linearization | `87614afee905fb8b1c16be79c40afa0979fae53f` | yes | yes | yes | deleted | Tip contained in origin/master and origin/main; not a primary branch and not checked out in a worktree. |
| WI-0039-null-task-results | `76010e604d706f1e849c7111fc23788c43f5d073` | no | no | yes | kept | Tip not contained in origin/master or origin/main: the branch has unpublished work and is kept as reference. It is merged only into the local, unpublished master, which does not make it deletable. |
| WI-0039-readiness-gates | `93a435ab4d02c9b233351cff3ec1725ea6f8fb0f` | no | no | no | kept | Tip not contained in origin/master or origin/main: the branch has unpublished work and is kept as reference. |
| WI-0040-fix-failing-unit-tests | `68c7a3284d764912228aa01609cbd15e0d42c95c` | yes | no | yes | deleted | Tip contained in origin/master; not a primary branch and not checked out in a worktree. |
| WI-0040-receipt-backed-mutations | `f438f6cc40c10bde6b7bcbc8ab6e07d57dc14477` | no | no | no | kept | Tip not contained in origin/master or origin/main: the branch has unpublished work and is kept as reference. |
| WI-0040-task-lifecycle-status-response | `ae18cb42e0b22c94d51d945ab75e8e37cd560085` | no | no | no | kept | Checked out in the worktree /home/michael/src/github/sdlc-wi-0040-task-lifecycle-status-response. Its tip is also not contained in origin/master or origin/main. |
| WI-0041-traceability-completeness | `f8ab46b4e6ea8f16ae2dcac92d362ddd2352a83a` | no | no | no | kept | Tip not contained in origin/master or origin/main: the branch has unpublished work and is kept as reference. |
| WI-0041-traceability-coverage | `c08c18d54cd7c6142f6863e7fe97eb5ad64bce37` | no | no | no | kept | Tip not contained in origin/master or origin/main: the branch has unpublished work and is kept as reference. |
| WI-0041-work-item-request-intake | `bd3b7a46da47c7b91f5ee401d3f069f76283d207` | no | no | yes | kept | Tip not contained in origin/master or origin/main: the branch has unpublished work and is kept as reference. It is merged only into the local, unpublished master, which does not make it deletable. |
| WI-0042-execution-evidence-closure | `021208ec008a485a60c0828bd23889c6d345348a` | no | no | no | kept | Tip not contained in origin/master or origin/main: the branch has unpublished work and is kept as reference. |
| WI-0043-resolvable-traceability-references | `6416715db7454e14ec2d64c11ef60a5f4a6fa183` | no | no | no | kept | Tip not contained in origin/master or origin/main: the branch has unpublished work and is kept as reference. |
| WI-0044-traceability-report-gates | `4004cb9f8541c41ccfeb5cd7033f4a6527df7a67` | no | no | no | kept | Tip not contained in origin/master or origin/main: the branch has unpublished work and is kept as reference. |
| WI-0048-request-capture | `3be6bed23989ec9158b2c1d20e110de1cfd00234` | no | no | no | kept | Tip not contained in origin/master or origin/main: the branch has unpublished work and is kept as reference. |
| WI-0050-remove-collection-list | `728f9621130b5ba84416f09a8269eb5c25ea2ca4` | no | no | no | kept | Checked out in the worktree /home/michael/src/github/sdlc-WI-0050-remove-collection-list. Its tip is also not contained in origin/master or origin/main. |
| WI-0051-work-item-new-edit | `99a89a1cbfd058f7b0c47d17adee63e18ae218ac` | no | no | no | kept | Checked out in the worktree /home/michael/src/github/sdlc-WI-0051-work-item-new-edit. Its tip is also not contained in origin/master or origin/main. |
| WI-0052-sdlc-agent-skill | `359cdf2cb204760ba85bbd230b1508160e5910ae` | no | no | yes | kept | Tip not contained in origin/master or origin/main: the branch has unpublished work and is kept as reference. It is merged only into the local, unpublished master, which does not make it deletable. |
| WI-0052-skill-install-symlink | `a0687c6f83fc7fa0c0dcfb2f0a75b45798c689ce` | no | no | yes | kept | Tip not contained in origin/master or origin/main: the branch has unpublished work and is kept as reference. It is merged only into the local, unpublished master, which does not make it deletable. |
| WI-0052-traceability-test-failures | `b4a8b1a98d2c6611ad12fc358fd6d8d225d9e57c` | no | no | no | kept | Tip not contained in origin/master or origin/main: the branch has unpublished work and is kept as reference. The request names this branch as one to keep for later reference. |
| WI-0054-isolated-git-env | `a88e8561d4899075427276b81db1b3c9e2f0691c` | no | no | yes | kept | Tip not contained in origin/master or origin/main: the branch has unpublished work and is kept as reference. It is merged only into the local, unpublished master, which does not make it deletable. |
| WI-0060-cli-help-standard | `7a768d219473a05eca5b52e58dd36bc57b435461` | no | no | no | kept | Checked out in the worktree /home/michael/src/github/sdlc-WI-0060-cli-help-standard. Its tip is also not contained in origin/master or origin/main. |
| WI-0064-work-item-next-dependencies | `dc96603ab60bb2ea1387a176185c41c0df62ac09` | no | no | no | kept | Checked out in the worktree /home/michael/src/github/sdlc-WI-0064-work-item-next-dependencies. Its tip is also not contained in origin/master or origin/main. |
| WI-0065-work-item-trace | `09b7f91328ce3e6079cb7c26d401187e39fd41ed` | no | no | no | kept | Checked out in the worktree /home/michael/src/github/sdlc-WI-0065-work-item-trace. Its tip is also not contained in origin/master or origin/main. |
| WI-0068-test-git-config-isolation | `05984d8b2c7cc15d16ae50e1975af594581306c7` | no | no | no | kept | Checked out in the worktree /home/michael/src/github/sdlc-WI-0068-test-git-config-isolation. Its tip is also not contained in origin/master or origin/main. |
| WI-0070-work-item-dispatch | `fed4e529f030ed650a61e09c39f2b563087fbafb` | no | no | no | kept | Checked out in the worktree /home/michael/src/github/sdlc-WI-0070-work-item-dispatch. Its tip is also not contained in origin/master or origin/main. |
| WI-0071-schema-gate-conformance | `a326c1564ac87ec624577204b48ef4966c65ff75` | no | no | yes | kept | Checked out in the worktree /home/michael/src/github/sdlc-WI-0071-schema-gate-conformance. Its tip is also not contained in origin/master or origin/main. |
| WI-0072-request-priority | `e12bcbdec246e95190cfcdeb075d1c3b50d5fb8c` | no | no | yes | kept | Checked out in the worktree /home/michael/src/github/sdlc-WI-0072-request-priority. Its tip is also not contained in origin/master or origin/main. |
| WI-0073-planning | `766fb980154e5db77f3c503ef2447e6725503a9e` | no | no | yes | kept | Checked out in the worktree /home/michael/src/github/sdlc-WI-0073-planning. Its tip is also not contained in origin/master or origin/main. |
| WI-0075-planning | `f10284a0990c449c12ecb617cb69e7856d915f54` | no | no | yes | kept | Checked out in the worktree /home/michael/src/github/sdlc-WI-0075-planning. Its tip is also not contained in origin/master or origin/main. |
| WI-0076-integrator-branch-cleanup | `9055bbdab17cfd93b624e1d32b259b121715aa0c` | no | no | no | kept | Checked out in the worktree /home/michael/src/github/sdlc-WI-0076-integrator-branch-cleanup. Its tip is also not contained in origin/master or origin/main. |
| WI-0077-merged-branch-cleanup | `8cd02418cf090c3701ceb412906d455731410403` | no | no | yes | kept | Checked out in the worktree /home/michael/src/github/sdlc-WI-0077-merged-branch-cleanup. Its tip is also not contained in origin/master or origin/main. |
| WI-0080-planning | `4a18bb4b5fa1ddbc48d624d0c240316bb5f0c973` | no | no | no | kept | Checked out in the worktree /home/michael/src/github/sdlc-WI-0080-planning. Its tip is also not contained in origin/master or origin/main. |
| WI-0083-planning | `364d56e50eb5af9a2901fb78f7bb7a9df1cdd552` | no | no | no | kept | Checked out in the worktree /home/michael/src/github/sdlc-WI-0083-planning. Its tip is also not contained in origin/master or origin/main. |
| WI-0084-planning | `00f3c521e8434b0d73b69e5f917932c4cd0a07ed` | no | no | yes | kept | Checked out in the worktree /home/michael/src/github/sdlc-WI-0084-planning. Its tip is also not contained in origin/master or origin/main. |
| WI-0085-planning | `64e131fd0b2b646172fd9d566490ce23338c4a0b` | no | no | yes | kept | Checked out in the worktree /home/michael/src/github/sdlc-WI-0085-planning. Its tip is also not contained in origin/master or origin/main. |
| main | `a09cac8e4b0592f904afa7ca0ac4d23f422cbab7` | no | no | no | kept | Primary branch; never a cleanup candidate. Its tip is also not contained in origin/master or origin/main. |
| main.old-head.wi-0053 | `d190d03bd78068ce555b08d55e50307e64a62a7d` | no | no | no | kept | Tip not contained in origin/master or origin/main: the branch has unpublished work and is kept as reference. |
| master | `64e131fd0b2b646172fd9d566490ce23338c4a0b` | no | no | yes | kept | Primary branch; never a cleanup candidate. Its tip is also not contained in origin/master or origin/main. |
