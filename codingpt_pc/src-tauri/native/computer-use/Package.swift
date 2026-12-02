// swift-tools-version: 6.0
// CodingPT Computer Use — 참고 앱(MIT, LICENSE.third-party)의 native/computer-use-macos 를 가져와 이름·차단 목록·상대 확인·멈춤 단축키를 바꿨다.
import PackageDescription

let package = Package(
    name: "CptComputerUse",
    platforms: [.macOS(.v14)],
    targets: [
        .target(name: "CptComputerUseCore", path: "Sources/CptComputerUseCore"),
        .executableTarget(name: "CptComputerUse", dependencies: ["CptComputerUseCore"], path: "Sources/CptComputerUse"),
    ]
)
