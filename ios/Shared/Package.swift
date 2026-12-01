// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "BBShared",
    platforms: [
        .iOS(.v26),
        .watchOS(.v26),
    ],
    products: [
        .library(name: "BBShared", targets: ["BBShared"]),
    ],
    targets: [
        .target(
            name: "BBShared",
            path: ".",
            exclude: ["Package.swift"],
            resources: [.process("Look/looks.json")],
            swiftSettings: [.enableUpcomingFeature("BareSlashRegexLiterals")]
        ),
    ],
    swiftLanguageModes: [.v5]
)
