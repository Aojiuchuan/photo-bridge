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

    static func originalName(for asset: PHAsset) -> String {
        if let resource = PHAssetResource.assetResources(for: asset).first {
            return resource.originalFilename
        }
        let stamp = Int((asset.creationDate ?? Date()).timeIntervalSince1970)
        return "IMG-\(stamp).jpg"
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
