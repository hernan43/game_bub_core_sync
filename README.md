# Game Bub Core Sync

An unofficial Electron utility that browses the [Game Bub Core Directory](https://cores.gamebub.net/) and installs third-party FPGA cores on a mounted Game Bub microSD card. No account or API token is needed.

## Run from source

Install Node.js 24 or later and npm. Unzip the project and run these commands inside its folder.

```sh
npm install
npm start
```

`npm run dist` builds a Windows NSIS installer, a macOS disk image, or a Linux AppImage on the corresponding OS. The macOS default follows the machine's architecture. On a Mac, use `npm run dist -- --mac --x64 --arm64` for separate Intel and Apple Silicon disk images. Mac builds are ad-hoc signed, which Apple Silicon needs, and are not notarized. Windows builds are unsigned. The included GitHub Actions workflow builds packages on all three operating systems when run manually or on a version tag. It uploads the packages as workflow artifacts.

The **Light** and **Dark** controls in the header use the Core Directory’s purple and lavender palette. On first launch, the app uses your system appearance. It remembers a theme you pick.

## Sync a card

1. On the handheld, select **Main Menu → Tools → Mount SD Card over USB** and connect it to the computer. A microSD reader works too and is faster for large transfers.
2. Choose **Choose SD card** and select the mounted volume itself. The app creates the top-level `cores` directory when needed.
3. Select your hardware revision. Rev 4 is the default for the commercial horizontal model. Use the **On card** or **Updates** filter to focus on existing cores.
4. The first time you select a card with work to do, the app checks all eligible cores for the selected revision. Adjust the selection and click **Sync selected**. On later launches, the header checkbox selects eligible visible rows. If multiple repositories publish the same ID, select the desired listing individually.
5. Once the sync completes, eject the card in your OS. The installed cores appear in the handheld's **Cores** menu on firmware with third-party core support.

The release column shows the minimum firmware where the publisher specifies it. **Release ↗** opens the publisher's notes for setup and ROM requirements. This app installs catalog ZIP contents under each selected core's folder. It leaves unrelated folders and files untouched. Firmware updates and any files distributed outside the selected core's folder are handled separately by the device or the user.

## BIOS sync

**Include BIOS from the MiSTer BIOS Database** is on by default. The app uses the same [BiosDB_MiSTer](https://github.com/ajgowans/BiosDB_MiSTer) database that [Update All](https://github.com/theypsilon/Update_All_MiSTer) uses. It checks the published file size and MD5, verifies the entry against a known compatible BIOS revision, and uses the filename required by the Game Bub core's `files.json`. BIOS files come from the database's upstream host. The source download contains no BIOS binaries.

The current mappings cover PlayStation (US, Japan, and Europe), NES/FDS, Atari Lynx, Saturn, 3DO (including optional Kanji), Apple IIGS, Macintosh LC, WonderSwan / Color, and Neo Geo MVS. Neo Geo prompts for the three system files at startup. Browse to that core's folder on the card and choose `sp-s2.sp1` (or your own UniBIOS), `sfix.sfix`, and `000-lo.lo` when prompted.

BIOS sync adds missing files without replacing existing ones. Use **BIOS needed** to find installed cores that still need files. Already-current cores can receive BIOS files without re-downloading the core ZIP. When a known BIOS match is unavailable, the sync summary or release notes provide manual setup instructions. This includes Amiga Kickstart, ColecoVision OS-7, and the Japanese Super CD-ROM System Version 3.0 required by the current PC Engine CD release.

## Arcade ROM sync

Enable **Include arcade ROM downloads**, choose **Show → Arcade ROMs**, select the cores you want, and click **Sync selected**. This also works with cores you already installed. Game Bub prompts for a game file at launch. Browse to the matching folder in the table.

| Core | Indexed game recipes | Folder |
| --- | ---: | --- |
| Capcom CPS-1 | 28 | `/roms/CPS1/` |
| Capcom CPS-1.5 | 5 | `/roms/CPS15/` |
| Capcom CPS-2 | 40 | `/roms/CPS2/` |
| Irem M72 | 11 | `/roms/M72/` |
| Irem M92 | 12 | `/roms/M92/` |
| Bally Midway MCR | 19 | `/roms/MCR/` |
| Universal Arcade | 31 | `/roms/Universal/` |
| Neo Geo MVS | 241 candidates | `/roms/NeoGeo/` |
| Sega System 1 | 18 game recipes | `/roms/SegaSystem1/` |
| Tecmo | 3 input sets | `/arcade-inputs/Tecmo/` |

For the MAME-based cores, the app uses the same compressed [ArcadeROMsDB_MiSTer](https://github.com/zakk4223/ArcadeROMsDB_MiSTer) index as Update All. It downloads just the indexed MAME or HBMAME archives needed by selected games, checks the archive size and MD5, verifies individual chip CRCs, and writes the assembled Game Bub files. A compatible chip can come from the merged parent named by the recipe. Each run fills missing files and reports unavailable or mismatched sets by game. Existing filenames on the card are preserved. Downloads can be large, especially for CPS-2.

MCR also needs the 32-byte SSIO timing PROM at `/cores/alanswx.MCR/ssio.prom`. The app looks for it in matching MAME archives and reports when it needs to be supplied separately.

**Neo Geo MVS** uses the ArcadeROMsDB project’s [Darksoft checksum index](https://github.com/zakk4223/ArcadeROMsDB_MiSTer/blob/main/darksoft_neogeo.json) and the [MiSTer Neo Geo cartridge definitions](https://github.com/MiSTer-devel/NeoGeo_MiSTer/blob/master/releases/romsets.xml). The source and cartridge definitions are indexed separately from the regular Update All arcade ZIP list. The app checks each ZIP and follows the [Game Bub port’s Darksoft converter](https://github.com/yankaihero/gamebub-mvs/blob/main/tools/darksoft2neo.py) to create the `.neo` file. It enforces the port converter’s 62 MiB SDRAM allowance and the core’s 64 MiB file limit. The candidate count includes games that may exceed those limits once unpacked. Keep **Include BIOS** enabled if the core still needs its three system files.

**Sega System 1** builds the index-0 ROM payload from each MRA in the publisher’s source archive. Core Sync checks the CRCs of the required chips when using an existing ZIP from `/arcade-inputs/SegaSystem1/` and downloads required archives when absent. The publisher's standalone HTML converter is at `mra_tool/mra-rom-converter.html` inside `src.rar` on the [Sega System 1 release page](https://github.com/Tsudakawa/Sega-System-1-game-bub-core-/releases/tag/1.0.1).

**Tecmo** downloads stage the original MRA and checked MAME ZIPs under `/arcade-inputs/Tecmo/`. Open the staged files with the publisher’s conversion workflow, then copy the resulting `.rom` files into a game folder on the SD card.

The included recipe metadata comes from [Jotego’s MiSTer distribution](https://github.com/jotego/jtcores_mister/tree/main/_Arcade), [the official MiSTer distribution](https://github.com/MiSTer-devel/Distribution_MiSTer/tree/main/_Arcade), and the Game Bub [MCR](https://github.com/alanswx/MCR_GameBub/releases/tag/v0.7.0) and [Universal](https://github.com/alanswx/Universal_GameBub/releases/tag/v0.3.0) builders. It describes archive names, chip checksums, and assembly layouts.

## Update behavior

The app reads the directory's published `cores.json` feed. It compares the installed `core.json` version against the catalog, skips current or newer installed cores, and labels versions it cannot compare. Enable **Update cores with unknown versions** to include these cores in the sync selection and install the latest catalog release when you click **Sync selected**. The option starts off and is saved between launches. If the installed and catalog versions still cannot be compared after syncing, the app can select that core again on the next card scan. The app also saves which release it installed in `.core-sync-release.json` inside each core's folder. If a publisher ships a new release without raising the version inside the core, the app still offers the update. Cores installed before version 0.4.3 have no such record. When the release tag and the version of one of those cores disagree, it is labeled **Reinstall to confirm**. Syncing it once records its release.

After a core package is installed, the sync summary shows the version read back from the card and reports any BIOS or arcade work separately. Use **Rescan** after editing the card outside the app.

Core archives are downloaded to a temporary folder on the computer, checked against the catalog size and SHA-256 when published, and checked again during extraction. The app stages the validated core on the card before moving it into `/cores/<Core ID>`. An update replaces files that the new package ships and copies forward other files already in that core's folder. As a result, custom edits to a file that is also shipped in a release are replaced on update. The app preserves cores outside the sync selection and files elsewhere on the SD card.

A batch can finish some cores before a cancellation or failure. If the card was removed mid-install, reconnect it and use **Recover card** if offered. Recovery restores the previous directory if the replacement was interrupted before it reached the final location. The app stores transaction files next to the `cores` directory in a hidden `.gamebub-core-sync` folder. Keep the card mounted until the app reports completion.

`npm test` runs integration checks using temporary directories in place of a mounted card.
