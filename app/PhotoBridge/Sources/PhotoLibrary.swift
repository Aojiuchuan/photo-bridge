import Foundation
import Photos
import UIKit

enum PhotoLibrary {

    static var status: PHAuthorizationStatus {
        PHPhotoLibrary.authorizationStatus(for: .readWrite)
    }

    /// Read access is requested through the `.readWrite` level — iOS has no read-only level.
    static func requestAccess() async -> PHAuthorizationStatus {
        await PHPhotoLibrary.requestAuthorization(for: .readWrite)
    }

    /// Newest photos created after `date`, oldest first so the desktop board lands on the latest one.
    static func newImages(after date: Date?, limit: Int = 80) -> [PHAsset] {
        let options = PHFetchOptions()
        options.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: true)]
        if let date {
            options.predicate = NSPredicate(format: "creationDate > %@", date as NSDate)
        }
        options.fetchLimit = limit

        let result = PHAsset.fetchAssets(with: .image, options: options)
        var assets: [PHAsset] = []
        assets.reserveCapacity(result.count)
        result.enumerateObjects { asset, _, _ in
            assets.append(asset)
        }
        return assets
    }

    /// 只取最近 N 张，按时间倒序拿再反转，推的时候从旧到新，电脑上最后落下的是最新一张。
    /// 首次连接只搬最近 80 张，不会把整个相册推到电脑上。
    static func latestImages(limit: Int = 80) -> [PHAsset] {
        let options = PHFetchOptions()
        options.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
        options.fetchLimit = limit

        let result = PHAsset.fetchAssets(with: .image, options: options)
        var assets: [PHAsset] = []
        assets.reserveCapacity(result.count)
        result.enumerateObjects { asset, _, _ in
            assets.append(asset)
        }
        return assets.reversed()
    }

    static func originalName(for asset: PHAsset) -> String {
        let original = PHAssetResource.assetResources(for: asset).first?.originalFilename
            ?? "IMG-\(Int((asset.creationDate ?? Date()).timeIntervalSince1970)).jpg"
        // 统一转成 JPEG 再发，名字也跟着换成 .jpg，免得电脑上显示成 .HEIC 却打不开
        let stem = (original as NSString).deletingPathExtension
        return "\(stem.isEmpty ? "IMG" : stem).jpg"
    }

    /// Downscale + re-encode so the desktop browser (which cannot read HEIC) always gets a JPEG.
    static func jpeg(for asset: PHAsset, maxPixel: CGFloat, quality: CGFloat) async -> Data? {
        await withCheckedContinuation { (continuation: CheckedContinuation<Data?, Never>) in
            DispatchQueue.global(qos: .userInitiated).async {
                let options = PHImageRequestOptions()
                options.isSynchronous = true
                options.deliveryMode = .highQualityFormat
                options.resizeMode = .exact
                options.isNetworkAccessAllowed = true

                var rendered: UIImage?
                PHImageManager.default().requestImage(
                    for: asset,
                    targetSize: CGSize(width: maxPixel, height: maxPixel),
                    contentMode: .aspectFit,
                    options: options
                ) { image, _ in
                    rendered = image
                }
                continuation.resume(returning: rendered?.jpegData(compressionQuality: quality))
            }
        }
    }
}

/// Bridges PHPhotoLibrary change notifications into a plain callback.
final class PhotoLibraryObserver: NSObject, PHPhotoLibraryChangeObserver {
    private let onChange: () -> Void

    init(onChange: @escaping () -> Void) {
        self.onChange = onChange
    }

    func photoLibraryDidChange(_ changeInstance: PHChange) {
        onChange()
    }
}
