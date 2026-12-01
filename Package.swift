// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "BankAgent",
    platforms: [.iOS(.v17), .macOS(.v13)],
    products: [.library(name: "BankAgentCore", targets: ["BankAgentCore"])],
    targets: [
        .target(name: "BankAgentCore", path: "ios/Domain"),
        .testTarget(name: "BankAgentCoreTests", dependencies: ["BankAgentCore"], path: "ios/Tests"),
    ]
)
