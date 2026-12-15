//
//  OnboardingConnectStep.swift
//  Ramble
//
//  Connect an agent on one screen: 1 copy the code (or the whole message,
//  for a chat), 2 paste it in your agent, 3 wait for it to connect. The steps
//  fill in as you go and the code never leaves, so it can be copied again at
//  any point. Continue
//  stays disabled until the relay reports a new connection.
//
//  The relay is only checked while this screen is up and a code is live,
//  same as the existing connect sheet.
//

import SwiftUI
import UIKit

struct OnboardingConnectStep: View {
    var continueTitle = "Continue"
    var laterTitle = "Set up later"
    let onContinue: () -> Void
    let onLater: () -> Void

    @ObservedObject private var relay = RelayService.shared
    @Environment(\.scenePhase) private var scenePhase

    @State private var stage: ConnectStage = .copy
    @State private var pairCode: RelayPairCode?
    /// Connections when the current code was issued; more than this means it was used.
    @State private var baselineCount = 0
    @State private var justCopied = false
    @State private var codeCopied = false
    /// The app went to the background after copying, i.e. they went to paste.
    @State private var leftAfterCopy = false
    @State private var isLoadingCode = false
    @State private var errorMessage: String?

    private static let pollInterval: Duration = .seconds(4)

    var body: some View {
        OnboardingPage {
            VStack(alignment: .leading, spacing: 24) {
                OnboardingHeadline(size: 34, alignment: .leading) {
                    Text("Connect ") + Text("your agent.").italic().foregroundColor(Color.obInkSoft)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                VStack(alignment: .leading, spacing: 0) {
                    ConnectStepRow(number: 1, state: rowState(0), title: "Copy your code", showsLine: true) {
                        VStack(alignment: .leading, spacing: 10) {
                            codeBox
                            messageBox
                        }
                    }
                    ConnectStepRow(number: 2, state: rowState(1), title: "Paste it in your agent", showsLine: true) {
                        Text("On its sign-in page. In a chat, send the message instead.")
                            .font(.system(size: 15))
                            .foregroundStyle(Color.obInkSoft)
                    }
                    ConnectStepRow(
                        number: 3,
                        state: rowState(2),
                        title: stepThreeTitle,
                        showsDots: stage == .waiting,
                        showsLine: false
                    ) {
                        stepThreeDetail
                    }
                }

                if let errorMessage {
                    VStack(alignment: .leading, spacing: 8) {
                        Label(errorMessage, systemImage: "exclamationmark.triangle.fill")
                            .font(.footnote)
                            .foregroundStyle(.red)
                        Button("Try again") { Task { await requestCode() } }
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(Color.brandAmber)
                    }
                }
            }
            .padding(.horizontal, 24)
            .padding(.top, 12)
            .padding(.bottom, 24)
            .animation(.smooth(duration: 0.3), value: stage)
        } bottomBar: {
            VStack(spacing: 0) {
                OnboardingPrimaryButton(title: continueTitle, isDisabled: stage != .connected, action: onContinue)
                if stage == .connected {
                    Color.clear.frame(height: 47)
                } else {
                    OnboardingSecondaryLink(title: laterTitle, action: onLater)
                }
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 12)
        }
        .task { if pairCode == nil { await requestCode() } }
        .task(id: pairCode?.code) { await waitForAgent() }
        .onChange(of: scenePhase) { _, phase in
            switch phase {
            case .background:
                if stage == .paste { leftAfterCopy = true }
            case .active:
                if leftAfterCopy && stage == .paste { stage = .waiting }
            default:
                break
            }
        }
    }

    // MARK: - Pieces

    /// The code in three groups of four, the same shape as the sign-in page's
    /// boxes, with "Copy code" as the main button. Tapping the code copies it too.
    private var codeBox: some View {
        VStack(spacing: 12) {
            codeGroups
            TimelineView(.periodic(from: .now, by: 1)) { context in
                let remaining = pairCode.map { Int($0.expiresAt.timeIntervalSince(context.date)) } ?? 0
                let expired = pairCode != nil && remaining <= 0
                VStack(spacing: 8) {
                    copyCodeButton(expired: expired)
                    Text(metaText(remaining: remaining, expired: expired))
                        .font(.system(size: 12))
                        .foregroundStyle(Color.obInkFaint)
                        .monospacedDigit()
                }
            }
        }
        .padding(14)
        .background(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .fill(Color(.secondarySystemGroupedBackground))
        )
        .padding(.top, 8)
    }

    private var codeGroups: some View {
        let groups = (pairCode?.code ?? "XXXX-XXXX-XXXX").split(separator: "-").map(String.init)
        return HStack(spacing: 5) {
            ForEach(Array(groups.enumerated()), id: \.offset) { index, group in
                if index > 0 {
                    Text("–")
                        .font(.system(size: 17, weight: .semibold, design: .monospaced))
                        .foregroundStyle(Color.codeChipText)
                }
                Text(group)
                    .font(.system(size: 20, weight: .bold, design: .monospaced))
                    .tracking(3)
                    .lineLimit(1)
                    .minimumScaleFactor(0.6)
                    .foregroundStyle(codeCopied ? Color.onOnboardingAmber : Color.obInk)
                    .frame(maxWidth: .infinity, minHeight: 50)
                    .background(
                        codeCopied ? Color.brandAmber : Color.brandAmberSoft,
                        in: RoundedRectangle(cornerRadius: 11, style: .continuous)
                    )
            }
        }
        .redacted(reason: pairCode == nil ? .placeholder : [])
        .contentShape(Rectangle())
        .onTapGesture { copyCode() }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(pairCode.map { "Pairing code, \($0.code)" } ?? "Pairing code")
        .accessibilityAction(named: "Copy code") { copyCode() }
    }

    @ViewBuilder
    private func copyCodeButton(expired: Bool) -> some View {
        if expired {
            Button {
                Task { await requestCode() }
            } label: {
                Label("New code", systemImage: "arrow.clockwise")
                    .modifier(WideAmberButton(prominent: true))
            }
            .buttonStyle(.plain)
            .disabled(isLoadingCode)
        } else {
            Button(action: copyCode) {
                Label(codeCopied ? "Copied" : "Copy code", systemImage: codeCopied ? "checkmark" : "doc.on.doc")
                    .contentTransition(.symbolEffect(.replace))
                    .modifier(WideAmberButton(prominent: stage == .copy && !codeCopied))
            }
            .buttonStyle(.plain)
            .disabled(pairCode == nil)
        }
    }

    /// The whole message, for agents you talk to in a chat. Secondary to the
    /// code, with its own Copy button.
    private var messageBox: some View {
        let message = PairingMessage.text(code: pairCode?.code ?? "XXXX-XXXX-XXXX")
        return VStack(alignment: .leading, spacing: 8) {
            ViewThatFits(in: .horizontal) {
                HStack {
                    messageTitle.fixedSize()
                    Spacer(minLength: 8)
                    copyMessageButton.fixedSize()
                }
                VStack(alignment: .leading, spacing: 8) {
                    messageTitle
                    copyMessageButton
                }
            }
            Text("\u{201C}\(message)\u{201D}")
                .font(.system(size: 13))
                .foregroundStyle(Color.obInkFaint)
                .fixedSize(horizontal: false, vertical: true)
                .redacted(reason: pairCode == nil ? .placeholder : [])
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .strokeBorder(Color.obHair, lineWidth: 1)
        )
    }

    private var messageTitle: some View {
        Text("Pasting into a chat?")
            .font(.system(size: 14, weight: .semibold))
            .foregroundStyle(Color.obInkSoft)
    }

    private var copyMessageButton: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            Button(action: copy) {
                Label(justCopied ? "Copied" : "Copy message", systemImage: justCopied ? "checkmark" : "doc.on.doc")
                    .contentTransition(.symbolEffect(.replace))
                    .modifier(CopyCapsule(prominent: false))
            }
            .buttonStyle(.plain)
            .disabled(pairCode.map { $0.expiresAt <= context.date } ?? true)
        }
    }

    private func metaText(remaining: Int, expired: Bool) -> String {
        if pairCode == nil { return isLoadingCode ? "Getting a code…" : " " }
        if expired { return "This code expired" }
        return "Works once · \(remaining / 60):\(String(format: "%02d", remaining % 60)) left"
    }

    private var stepThreeTitle: String {
        switch stage {
        case .connected: return "Connected"
        case .waiting: return "Waiting for your agent"
        default: return "Wait for it to connect"
        }
    }

    @ViewBuilder
    private var stepThreeDetail: some View {
        switch stage {
        case .waiting:
            Text("Usually under a minute.")
                .font(.system(size: 15))
                .foregroundStyle(Color.obInkSoft)
        case .connected:
            Label("Checked in just now", systemImage: "checkmark.circle.fill")
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(Color.brandAmber)
                .padding(.vertical, 5)
                .padding(.horizontal, 10)
                .background(Color.brandAmberSoft, in: Capsule())
                .padding(.top, 4)
                .transition(.scale.combined(with: .opacity))
        default:
            EmptyView()
        }
    }

    private func rowState(_ index: Int) -> ConnectStepRowState {
        let current = stage.rawValue
        if index < current { return .done }
        if index == current { return .current }
        return .upcoming
    }

    // MARK: - Actions

    /// Copies the whole message, for an agent you talk to in a chat.
    private func copy() {
        guard let pairCode, pairCode.expiresAt > .now else { return }
        UIPasteboard.general.string = PairingMessage.text(code: pairCode.code)
        HapticService.success()
        justCopied = true
        if stage == .copy { stage = .paste }
        Task {
            try? await Task.sleep(for: .seconds(2))
            justCopied = false
        }
    }

    /// Copies only the pairing code, for a connector's sign-in page.
    private func copyCode() {
        guard let pairCode, pairCode.expiresAt > .now else { return }
        UIPasteboard.general.string = pairCode.code
        HapticService.success()
        codeCopied = true
        if stage == .copy { stage = .paste }
        Task {
            try? await Task.sleep(for: .seconds(2))
            codeCopied = false
        }
    }

    private func requestCode() async {
        isLoadingCode = true
        errorMessage = nil
        defer { isLoadingCode = false }
        do {
            _ = try? await relay.refreshConnections()
            baselineCount = relay.connections.count
            pairCode = try await relay.createPairCode()
            if stage != .connected {
                stage = .copy
                leftAfterCopy = false
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    /// Checks the relay every few seconds while a live code is on screen.
    /// Errors stay quiet; the next tick retries.
    private func waitForAgent() async {
        guard let code = pairCode else { return }
        while !Task.isCancelled, code.expiresAt > .now, stage != .connected {
            try? await Task.sleep(for: Self.pollInterval)
            guard !Task.isCancelled,
                  let list = try? await relay.refreshConnections(),
                  list.count > baselineCount
            else { continue }
            HapticService.success()
            stage = .connected
            return
        }
    }
}

// MARK: - Stage

private enum ConnectStage: Int {
    case copy, paste, waiting, connected
}

enum ConnectStepRowState {
    case upcoming, current, done
}

// MARK: - Step row

/// A numbered step with a connecting line down to the next one. The line
/// turns amber once the step is done.
struct ConnectStepRow<Detail: View>: View {
    let number: Int
    let state: ConnectStepRowState
    let title: String
    var showsDots: Bool = false
    let showsLine: Bool
    @ViewBuilder let detail: () -> Detail

    var body: some View {
        HStack(alignment: .top, spacing: 14) {
            VStack(spacing: 6) {
                StepBadge(number: number, state: state)
                if showsLine {
                    Capsule()
                        .fill(state == .done ? Color.brandAmber : Color.obHair)
                        .frame(width: 2)
                        .frame(maxHeight: .infinity)
                }
            }
            .frame(width: 28)

            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(title)
                        .font(.system(size: 17, weight: .semibold))
                        .foregroundStyle(state == .upcoming ? Color.obInkFaint : Color.obInk)
                    if showsDots {
                        WaitingDots()
                    }
                }
                detail()
            }
            .padding(.top, 3)
            .padding(.bottom, showsLine ? 20 : 0)
        }
        .fixedSize(horizontal: false, vertical: true)
    }
}

private struct StepBadge: View {
    let number: Int
    let state: ConnectStepRowState
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        ZStack {
            Circle().fill(fill)
            if state == .done {
                Image(systemName: "checkmark")
                    .font(.system(size: 13, weight: .bold))
                    .foregroundStyle(Color.onOnboardingAmber)
            } else {
                Text("\(number)")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(state == .current ? Color.brandAmber : Color.obInkFaint)
            }
        }
        .frame(width: 28, height: 28)
        .background {
            if state == .current && !reduceMotion {
                Circle()
                    .stroke(Color.brandAmber, lineWidth: 2)
                    .phaseAnimator([false, true]) { ring, expanded in
                        ring
                            .scaleEffect(expanded ? 1.7 : 1)
                            .opacity(expanded ? 0 : 0.5)
                    } animation: { expanded in
                        expanded ? .easeOut(duration: 1.4) : .linear(duration: 0)
                    }
            }
        }
        .accessibilityHidden(true)
    }

    private var fill: Color {
        switch state {
        case .done: return Color.brandAmber
        case .current: return Color.brandAmberSoft
        case .upcoming: return Color(.tertiarySystemFill)
        }
    }
}

/// Three amber dots that bounce while waiting.
private struct WaitingDots: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        TimelineView(.animation(minimumInterval: 1.0 / 30.0, paused: reduceMotion)) { context in
            let t = context.date.timeIntervalSinceReferenceDate
            HStack(spacing: 4) {
                ForEach(0..<3, id: \.self) { index in
                    let wave = max(0, sin(t * 5 - Double(index) * 0.7))
                    Circle()
                        .fill(Color.brandAmber)
                        .frame(width: 6, height: 6)
                        .opacity(0.3 + 0.7 * wave)
                        .offset(y: -3 * wave)
                }
            }
        }
        .accessibilityHidden(true)
    }
}

/// The small Copy / Copy again / New code capsule under the message.
private struct CopyCapsule: ViewModifier {
    let prominent: Bool

    func body(content: Content) -> some View {
        content
            .font(.system(size: 15, weight: .semibold))
            .foregroundStyle(prominent ? Color.onOnboardingAmber : Color.obInk)
            .padding(.horizontal, 14)
            .frame(height: 34)
            .background(prominent ? Color.brandAmber : Color(.tertiarySystemFill), in: Capsule())
    }
}

/// The full-width button under the code: amber until the code is copied,
/// then quiet, so the screen keeps one amber call to action.
private struct WideAmberButton: ViewModifier {
    let prominent: Bool

    func body(content: Content) -> some View {
        content
            .font(.system(size: 16, weight: .semibold))
            .foregroundStyle(prominent ? Color.onOnboardingAmber : Color.obInk)
            .frame(maxWidth: .infinity, minHeight: 46)
            .background(
                prominent ? Color.brandAmber : Color(.tertiarySystemFill),
                in: RoundedRectangle(cornerRadius: 12, style: .continuous)
            )
            .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
    }
}

private extension Color {
    /// Amber for the dashes between the code's groups: #b45309 in light, a
    /// lighter amber in dark.
    static let codeChipText = Color(UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0xFB / 255, green: 0xBF / 255, blue: 0x5A / 255, alpha: 1)
            : UIColor(red: 0xB4 / 255, green: 0x53 / 255, blue: 0x09 / 255, alpha: 1)
    })
}

extension Color {
    /// Label color on a filled amber control. White lacks contrast on the
    /// bright dark-mode amber, so dark mode uses near-black.
    static let onOnboardingAmber = Color(UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0x1F / 255, green: 0x14 / 255, blue: 0x04 / 255, alpha: 1)
            : .white
    })
}

#Preview {
    OnboardingConnectStep(onContinue: {}, onLater: {})
        .background(Color(.systemGroupedBackground))
}
