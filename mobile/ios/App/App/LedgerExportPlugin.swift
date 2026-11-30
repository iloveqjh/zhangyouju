import Capacitor
import UIKit

final class LedgerViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(LedgerExportPlugin())
    }
}

@objc(LedgerExportPlugin)
final class LedgerExportPlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "LedgerExportPlugin"
    let jsName = "LedgerExport"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "shareJson", returnType: CAPPluginReturnPromise)
    ]

    @objc func shareJson(_ call: CAPPluginCall) {
        guard let filename = call.getString("filename"),
              filename.range(of: #"\ALedger-[A-Za-z0-9.-]{1,96}\.json\z"#, options: .regularExpression) != nil,
              let json = call.getString("json") else {
            call.reject("导出参数无效。")
            return
        }

        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        let file = directory.appendingPathComponent(filename, isDirectory: false)
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
            try Data(json.utf8).write(to: file, options: [.atomic, .completeFileProtection])
        } catch {
            try? FileManager.default.removeItem(at: directory)
            call.reject("无法生成导出文件。")
            return
        }

        DispatchQueue.main.async {
            guard let controller = self.bridge?.viewController,
                  controller.viewIfLoaded?.window != nil,
                  controller.presentedViewController == nil else {
                try? FileManager.default.removeItem(at: directory)
                call.reject("无法打开系统分享面板，请重试。")
                return
            }

            let sheet = UIActivityViewController(activityItems: [file], applicationActivities: nil)
            if let popover = sheet.popoverPresentationController {
                popover.sourceView = controller.view
                popover.sourceRect = CGRect(x: controller.view.bounds.midX, y: controller.view.bounds.midY, width: 1, height: 1)
                popover.permittedArrowDirections = []
            }
            sheet.completionWithItemsHandler = { _, _, _, error in
                try? FileManager.default.removeItem(at: directory)
                if error == nil {
                    call.resolve()
                } else {
                    call.reject("系统未能完成文件导出，请重试。")
                }
            }
            controller.present(sheet, animated: true)
        }
    }
}
