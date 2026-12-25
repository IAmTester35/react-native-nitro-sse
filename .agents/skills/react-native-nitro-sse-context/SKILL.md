---
name: react-native-nitro-sse-context
description: Provides architectural context for the react-native-nitro-sse library — a Server-Sent Events (SSE) solution for React Native using Nitro Modules (JSI). Use this skill when working in the react-native-nitro-sse repository, or when asked about JSI architecture, TypeScript/Kotlin/Swift code, Nitrogen codegen, event buffering, threading serialization, lifecycle management, network monitoring, or writing/running unit tests for JS/Android/iOS.
---

# react-native-nitro-sse — Project Context

This file serves as the main entry point for the **react-native-nitro-sse** Custom Skill. Keep it concise and clear. In-depth technical details are located in specialized reference documents within the `references/` directory.

## 1. Project Overview

- **Project Name:** `react-native-nitro-sse`
- **Objective:** Server-Sent Events (SSE) client library for React Native built on **Nitro Modules (JSI)**, supporting background lifecycle management, event batching, and automatic reconnection.
- **Type:** Open-source React Native Native Module (Library & Workspaces Monorepo).
- **Author:** IAmTester35

## 2. Multi-Language Tech Stack

| Component          | Main Tech / Library                                                     | Role & Key Characteristics                                                                           |
| ------------------ | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| **JS/TS Layer**    | TypeScript, React Native                                                | Public interface (`SseClient`), JSI Spec (`NitroSse.nitro.ts`), option validation, JSON parsing & dispatch (`NitroSseClient.ts`) |
| **Binding Glue**   | Nitro Modules (`nitrogen`)                                              | Code generation CLI creating C++/JSI glue connecting JS to Native Swift/Kotlin                       |
| **iOS Native**     | Swift, URLSession (Native), Network.framework           | Socket streaming via URLSessionDataDelegate, WHATWG SseEventParser, Dispatcher thread safety, NWPathMonitor, UIApplication lifecycle |
| **Android Native** | Kotlin, OkHttp, ProcessLifecycleOwner                                   | Socket streaming via OkHttp `Call`, WHATWG `SseEventReader`, HandlerThread single-threaded execution, ConnectivityManager                       |
| **DevTools**       | Objective-C++ (`NitroSseNetworkInspector`), Kotlin (`NetworkInspector`) | Real-time HTTP stream tracing directly in React Native DevTools                                      |
| **Testing**        | Jest (JS), JUnit + Robolectric (Android), XCTest (iOS)                  | Multi-layered unit testing from JS API down to native logic                                          |

## 3. Directory Map

```text
react-native-nitro-sse/
├── src/                          # TypeScript Source
│   ├── NitroSse.nitro.ts         # JSI Spec interface definition for Nitrogen
│   ├── SseInterface.ts           # Types, Interfaces, Config, Event DTOs
│   ├── NitroSseClient.ts         # Wrapper class: option validation, JSON parsing, event dispatch
│   ├── index.ts                  # Default entry; index.native.ts / index.web.ts per platform
│   ├── createAutoNitroSse.ts     # Factory of the default entry: native, Fetch driver on Web
│   ├── createNitroSse.native.ts  # Native factory (createNitroSse.web.ts: Web factory)
│   ├── useNitroSse.ts            # createUseNitroSse(factory); each entry binds its own
│   ├── sharedExports.ts          # Exports common to the three entries
│   └── __tests__/                # Jest unit tests for TS API
├── ios/                          # iOS Native Source (Swift & ObjC++)
│   ├── NitroSse.swift            # Core class implementing HybridNitroSseSpec
│   ├── SseConnectionHandler.swift# Native URLSessionDataDelegate & WHATWG SseEventParser
│   ├── SseLifecycleManager.swift # Listens to background/foreground transitions
│   ├── SseNetworkMonitor.swift   # Tracks WiFi <-> Cellular transitions via NWPathMonitor
│   ├── SseEventBuffer.swift      # Event batching by batchingIntervalMs / maxBufferSize
│   ├── SseReconnectStrategy.swift# Exponential Backoff & Jitter
│   └── Tests/                    # XCTest suite for iOS native logic (Wire protocol, Handler, Coordinator)
├── android/                      # Android Native Source (Kotlin)
│   ├── src/main/java/com/margelo/nitro/nitrosse/
│   │   ├── NitroSse.kt           # Core class implementing HybridNitroSseSpec
│   │   ├── SseConnectionHandler.kt # OkHttp Call + SseEventReader stream
│   │   ├── SseLifecycleManager.kt # ProcessLifecycleOwner observer
│   │   ├── SseNetworkMonitor.kt  # ConnectivityManager.NetworkCallback
│   │   ├── SseEventBuffer.kt     # HandlerThread event batching
│   │   └── SseReconnectStrategy.kt
│   └── src/test/java/...         # JUnit / Robolectric tests for Android logic
├── nitrogen/                     # Nitrogen autogenerated C++/JSI bindings
├── example/                      # React Native workspace app & local SSE test server
│   └── script/sse-server.mjs     # Node.js local SSE test server (`yarn server`)
├── nitro.json                    # Cxx namespace & autolinking config for Nitrogen
└── package.json                  # Monorepo scripts, build setup, dependencies
```

## 4. Core Architectural Principles

1. **JSI Architecture**: JS-native communication executes directly via JSI Hybrid Objects without the asynchronous bridge.
2. **Single-Threaded Serialization**: Mutable state and native network callbacks execute on a dedicated `SseDispatcher` (`DispatchQueue` on iOS, `HandlerThread` on Android) to avoid race conditions.
3. **Event Batching (`SseEventBuffer`)**: Batches events based on `batchingIntervalMs` before dispatching to JS. Flushes immediately when reaching `maxBufferSize`.
4. **Lifecycle Management (`SseLifecycleManager`)**: Pauses connection when app enters background (unless `backgroundExecution: true`) and resumes on foreground.
5. **Network Monitoring (`SseNetworkMonitor`)**: Listens to interface changes (WiFi <-> Cellular) to reconnect inactive streams.
6. **Versioned Reconnections**: Uses a `connectionAttemptVersion` counter to ignore callbacks from previous connection attempts.
7. **Canonical Testing Endpoint**: All test suites (JS/TS, Android, iOS) standardize on `const TEST_URL = 'http://localhost:33333/events'` matching `example/script/sse-server.mjs` instead of arbitrary URLs.

## 5. Reference Documentation (Progressive Disclosure)

| Document                                                                       | When to Read                                                                                                            |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| [`references/architecture.md`](references/architecture.md)                     | Understanding JSI bindings, Threading Dispatchers, Backpressure buffer, Lifecycle & DevTools inspector.                 |
| [`references/conventions.md`](references/conventions.md)                       | Adding or modifying code in TS, Kotlin, or Swift. Covers thread-safety & error handling conventions.                    |
| [`references/native-implementations.md`](references/native-implementations.md) | Working deeply with iOS native components (URLSession/GCD) or Android native components (OkHttp/HandlerThread). |
| [`references/testing-guide.md`](references/testing-guide.md)                   | Writing new unit tests for Jest, JUnit (Android), or XCTest (iOS) and running test suites.                              |
| [`references/workflows.md`](references/workflows.md)                           | Running codegen (`nitrogen`), starting the example app, running CI checks, or releasing packages.                       |
| [`references/troubleshooting.md`](references/troubleshooting.md)               | Resolving Nitrogen version drift, `JS Dispatcher destroyed` crashes, HandlerThread leaks, or iOS background expiration. |
| [`references/sse-benchmark.md`](references/sse-benchmark.md)                   | Running high-throughput SSE benchmarks, clock sync, diagnosing event coalescing, latency & GC profiling.                |
