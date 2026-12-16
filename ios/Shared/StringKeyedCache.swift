import Foundation

/// Bounded in-memory cache keyed by `String`, wrapping `NSCache` for value types.
public final class StringKeyedCache<Value>: @unchecked Sendable {
    private final class Box {
        let value: Value
        init(_ value: Value) { self.value = value }
    }

    private let cache = NSCache<NSString, Box>()

    public init(countLimit: Int) {
        cache.countLimit = countLimit
    }

    public subscript(_ key: String) -> Value? {
        get { cache.object(forKey: key as NSString)?.value }
        set {
            if let newValue {
                cache.setObject(Box(newValue), forKey: key as NSString)
            } else {
                cache.removeObject(forKey: key as NSString)
            }
        }
    }

    public func getOrInsert(_ key: String, _ make: () -> Value) -> Value {
        if let hit = self[key] { return hit }
        let value = make()
        self[key] = value
        return value
    }
}
