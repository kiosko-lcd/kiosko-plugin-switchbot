// Listens to Bluetooth LE advertisements through CoreBluetooth and prints
// those of SwitchBot devices as JSON lines on standard output. Part of
// kiosko-plugin-switchbot (MIT). It never connects, pairs or writes: it only
// scans, and stops when its standard input closes or after the seconds given.
//
//   switchbot-listen [seconds]
//
// Lines:
//   {"state":"poweredOn","auth":"allowedAlways"}       the adapter, when it changes
//   {"id":"<uuid>","rssi":-71,"md":{"0969":"…"},"sd":{"fd3d":"…"},"name":"…"}
import CoreBluetooth
import Foundation

setvbuf(stdout, nil, _IOLBF, 0)

func hex(_ d: Data) -> String { d.map { String(format: "%02x", $0) }.joined() }

func emit(_ o: [String: Any]) {
  guard let j = try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys]),
        let s = String(data: j, encoding: .utf8) else { return }
  print(s)
}

let companies: Set<UInt16> = [0x0969, 0x0059]
let services: Set<String> = ["fd3d", "0d00"]

func authName() -> String {
  switch CBManager.authorization {
  case .allowedAlways: return "allowedAlways"
  case .denied: return "denied"
  case .restricted: return "restricted"
  case .notDetermined: return "notDetermined"
  @unknown default: return "unknown"
  }
}

func stateName(_ s: CBManagerState) -> String {
  switch s {
  case .poweredOn: return "poweredOn"
  case .poweredOff: return "poweredOff"
  case .unauthorized: return "unauthorized"
  case .unsupported: return "unsupported"
  case .resetting: return "resetting"
  case .unknown: return "unknown"
  @unknown default: return "unknown"
  }
}

final class Listener: NSObject, CBCentralManagerDelegate {
  var central: CBCentralManager!

  override init() {
    super.init()
    // No power alert: an adapter that is off stays off, and the plugin says so.
    central = CBCentralManager(delegate: self, queue: nil, options: [CBCentralManagerOptionShowPowerAlertKey: false])
  }

  func centralManagerDidUpdateState(_ c: CBCentralManager) {
    emit(["state": stateName(c.state), "auth": authName()])
    if c.state == .poweredOn {
      // Every advertisement, not only the first of each device.
      c.scanForPeripherals(withServices: nil, options: [CBCentralManagerScanOptionAllowDuplicatesKey: true])
    }
  }

  func centralManager(_ c: CBCentralManager, didDiscover p: CBPeripheral, advertisementData ad: [String: Any], rssi: NSNumber) {
    var o: [String: Any] = ["id": p.identifier.uuidString]
    var ours = false
    if let m = ad[CBAdvertisementDataManufacturerDataKey] as? Data, m.count >= 2 {
      let company = UInt16(m[m.startIndex]) | UInt16(m[m.startIndex + 1]) << 8
      if companies.contains(company) {
        o["md"] = [String(format: "%04x", company): hex(m.dropFirst(2))]
        ours = true
      }
    }
    if let s = ad[CBAdvertisementDataServiceDataKey] as? [CBUUID: Data] {
      var sd: [String: String] = [:]
      for (k, v) in s where services.contains(k.uuidString.lowercased()) { sd[k.uuidString.lowercased()] = hex(v) }
      if !sd.isEmpty { o["sd"] = sd; ours = true }
    }
    guard ours else { return }
    let r = rssi.intValue
    if r != 127 { o["rssi"] = r }
    if let n = ad[CBAdvertisementDataLocalNameKey] as? String { o["name"] = n }
    emit(o)
  }
}

// Bluetooth permission (TCC) is asked for the "responsible" process: the app
// that started this one (Terminal, sshd, Kiosko's node), not this helper. So
// that it is asked for, and remembered for, this helper whoever starts it, it
// starts itself again as its own responsible process, as Chromium, LLDB and
// VS Code do with their helpers (responsibility_spawnattrs_setdisclaim).
// When that is not there, it goes on as it is.
typealias Disclaim = @convention(c) (UnsafeMutablePointer<posix_spawnattr_t?>, Int32) -> Int32
func respawnDisclaimed() -> Never? {
  guard ProcessInfo.processInfo.environment["SWITCHBOT_LISTEN_CHILD"] == nil,
        let sym = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_spawnattrs_setdisclaim") else { return nil }
  let disclaim = unsafeBitCast(sym, to: Disclaim.self)
  var attr: posix_spawnattr_t?
  posix_spawnattr_init(&attr)
  defer { posix_spawnattr_destroy(&attr) }
  guard disclaim(&attr, 1) == 0 else { return nil }
  setenv("SWITCHBOT_LISTEN_CHILD", "1", 1)
  let path = CommandLine.arguments[0]
  let argv: [UnsafeMutablePointer<CChar>?] = CommandLine.arguments.map { strdup($0) } + [nil]
  var pid: pid_t = 0
  guard posix_spawn(&pid, path, nil, &attr, argv, environ) == 0 else { return nil }
  for sig in [SIGTERM, SIGINT, SIGHUP] {
    signal(sig, SIG_IGN)
    let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
    src.setEventHandler { kill(pid, SIGTERM) }
    src.resume()
    sources.append(src)
  }
  DispatchQueue.global().async {
    var status: Int32 = 0
    while waitpid(pid, &status, 0) < 0 && errno == EINTR {}
    exit((status & 0x7f) == 0 ? (status >> 8) & 0xff : 1)
  }
  RunLoop.main.run()
  exit(0)
}
var sources: [DispatchSourceSignal] = []
respawnDisclaimed()

let listener = Listener()

// Ends when standard input closes (its parent went), or after the seconds given.
FileHandle.standardInput.readabilityHandler = { h in
  if h.availableData.isEmpty { exit(0) }
}
if CommandLine.arguments.count > 1, let s = Double(CommandLine.arguments[1]), s > 0 {
  DispatchQueue.main.asyncAfter(deadline: .now() + s) { exit(0) }
}
signal(SIGTERM, SIG_IGN)
let term = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
term.setEventHandler { exit(0) }
term.resume()
RunLoop.main.run()
