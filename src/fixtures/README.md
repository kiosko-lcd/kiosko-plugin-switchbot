# Fixtures

What the readers get back, for the parsers' tests. Line endings are kept as
they are (`.gitattributes`).

| File | What | Where its shape comes from |
|---|---|---|
| `bluez-scan.json` | `busctl --json=short --system call org.bluez / org.freedesktop.DBus.ObjectManager GetManagedObjects` during an LE discovery: four SwitchBot devices (three Indoor/Outdoor Thermo-Hygrometers, one heard without its scan response, and a device of type `0x6d`) and one other advertiser | Captured on Ubuntu (BlueZ 5.85, systemd 259) on 2026-11-23; the adapter's address and name and the other advertiser replaced, properties not used trimmed |
| `corebluetooth-scan.jsonl` | What the macOS helper (`macos/switchbot-listen.swift`) writes during a window: the adapter's state, then one line per advertisement. Two Indoor/Outdoor Thermo-Hygrometers and the Presence Sensor of the plugin's author, pySwitchbot's open Contact Sensor, a scan response heard alone, an old-firmware (0x0059) device and a stray line | Built from the same bytes BlueZ gave on Linux (`decode.test.ts`): CoreBluetooth hands the same manufacturer and service data. The UUIDs (each Mac's own for each device) replaced by made-up ones |
| `corebluetooth-denied-ssh.jsonl` | The helper started over ssh, without the responsibility trick: macOS doesn't let sshd ask for Bluetooth permission | Captured on macOS 26.5.1 (Apple Silicon) on 2026-11-30 |

The advertisements in `decode.test.ts` are the plugin author's devices, as
BlueZ gave them, and pySwitchbot's test advertisements
(tests/test_adv_parser.py), written the same way.
