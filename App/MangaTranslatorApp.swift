import SwiftUI
import UIKit

@main
struct MangaTranslatorApp: App {
    var body: some Scene {
        WindowGroup {
            HomeView()
                .preferredColorScheme(.dark)
        }
    }
}

private enum Palette {
    static let backgroundTop = Color(red: 0.05, green: 0.11, blue: 0.15)
    static let backgroundBottom = Color(red: 0.08, green: 0.18, blue: 0.22)
    static let card = Color.white.opacity(0.07)
    static let stroke = Color.white.opacity(0.12)
    static let mint = Color(red: 0.72, green: 0.95, blue: 0.87)
    static let textSecondary = Color.white.opacity(0.72)
}

struct HomeView: View {
    private var version: String {
        let short = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.1.0"
        let build = Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "1"
        return "\(short) (\(build))"
    }

    var body: some View {
        ZStack {
            LinearGradient(colors: [Palette.backgroundTop, Palette.backgroundBottom],
                           startPoint: .top, endPoint: .bottom)
                .ignoresSafeArea()
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    header
                    stepsCard
                    settingsCard
                    privacyCard
                    footer
                }
                .padding(.horizontal, 20)
                .padding(.top, 24)
                .padding(.bottom, 32)
            }
        }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 10) {
            ZStack {
                RoundedRectangle(cornerRadius: 20, style: .continuous)
                    .fill(Color.white.opacity(0.10))
                    .frame(width: 72, height: 72)
                Image(systemName: "character.bubble.fill")
                    .font(.system(size: 34, weight: .semibold))
                    .foregroundStyle(Palette.mint)
            }
            Text("Переводчик манги")
                .font(.system(size: 32, weight: .bold, design: .rounded))
                .foregroundStyle(.white)
            Text("Расширение для Safari на iPhone. Распознаёт текст на страницах манги и в новеллах прямо на устройстве, переводит на русский с памятью серии и вписывает перевод в облачка.")
                .font(.system(size: 16))
                .foregroundStyle(Palette.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var stepsCard: some View {
        VStack(alignment: .leading, spacing: 14) {
            Label("Как включить", systemImage: "checklist")
                .font(.system(size: 19, weight: .semibold))
                .foregroundStyle(.white)
            step(number: 1,
                 title: "Откройте настройки расширения",
                 text: "Настройки → Приложения → Safari → Расширения → «Переводчик манги». Включите «Разрешить расширение» и разрешите доступ к сайтам, где читаете.")
            step(number: 2,
                 title: "Добавьте ключ API",
                 text: "В Safari нажмите значок расширения рядом с адресной строкой (пазл или «аА») → «Переводчик манги». В открывшемся окне добавьте ключ провайдера (Groq, Gemini, Cloudflare Workers AI, OpenRouter или Cohere). Ключ хранится в связке ключей iOS и никуда не отправляется, кроме API выбранного провайдера.")
            step(number: 3,
                 title: "Откройте главу",
                 text: "Зайдите на страницу главы манги или новеллы. У правого края появится полупрозрачная кнопка с облачками. Нажмите её — перевод начнётся с текущей страницы. Долгое нажатие открывает меню (остановить, показать оригинал, реплики без позиции).")
        }
        .padding(18)
        .background(RoundedRectangle(cornerRadius: 22, style: .continuous).fill(Palette.card))
        .overlay(RoundedRectangle(cornerRadius: 22, style: .continuous).stroke(Palette.stroke, lineWidth: 1))
    }

    private func step(number: Int, title: String, text: String) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Text("\(number)")
                .font(.system(size: 15, weight: .bold, design: .rounded))
                .foregroundStyle(Palette.backgroundTop)
                .frame(width: 28, height: 28)
                .background(Circle().fill(Palette.mint))
            VStack(alignment: .leading, spacing: 3) {
                Text(title)
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(.white)
                Text(text)
                    .font(.system(size: 14))
                    .foregroundStyle(Palette.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private var settingsCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label("Настройки и память серий", systemImage: "slider.horizontal.3")
                .font(.system(size: 19, weight: .semibold))
                .foregroundStyle(.white)
            Text("Язык источника, звукоподражания, список ключей и накопленная память серий (имена, термины, пересказ глав) находятся в окне расширения в Safari. Память хранится на этом iPhone и переиспользуется в следующих главах, даже если вернуться к серии через недели.")
                .font(.system(size: 14))
                .foregroundStyle(Palette.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
            Button {
                if let url = URL(string: UIApplication.openSettingsURLString) {
                    UIApplication.shared.open(url)
                }
            } label: {
                Label("Открыть настройки приложения", systemImage: "gear")
                    .font(.system(size: 16, weight: .semibold))
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 12)
            }
            .buttonStyle(.plain)
            .foregroundStyle(Palette.backgroundTop)
            .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(Palette.mint))
        }
        .padding(18)
        .background(RoundedRectangle(cornerRadius: 22, style: .continuous).fill(Palette.card))
        .overlay(RoundedRectangle(cornerRadius: 22, style: .continuous).stroke(Palette.stroke, lineWidth: 1))
    }

    private var privacyCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label("Что происходит с данными", systemImage: "lock.shield")
                .font(.system(size: 17, weight: .semibold))
                .foregroundStyle(.white)
            Text("Распознавание текста (Apple Vision) идёт на устройстве. В интернет уходит только сам текст реплик и память серии — в API выбранного вами провайдера. Ключи лежат в связке ключей iOS. Исходные изображения страниц никуда не загружаются.")
                .font(.system(size: 14))
                .foregroundStyle(Palette.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(18)
        .background(RoundedRectangle(cornerRadius: 22, style: .continuous).fill(Palette.card))
        .overlay(RoundedRectangle(cornerRadius: 22, style: .continuous).stroke(Palette.stroke, lineWidth: 1))
    }

    private var footer: some View {
        Text("Версия \(version) · личная сборка")
            .font(.system(size: 12))
            .foregroundStyle(Color.white.opacity(0.45))
            .frame(maxWidth: .infinity)
            .padding(.top, 4)
    }
}
