import Foundation

extension String {
    private static let urlPathSegmentAllowed = CharacterSet.urlPathAllowed.subtracting(CharacterSet(charactersIn: "/?#"))
    private static let urlQueryValueAllowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))

    /// Percent-encodes a single URL path segment (encoding `/`, `?`, `#`, spaces, etc.).
    public var urlPathSegmentEncoded: String {
        addingPercentEncoding(withAllowedCharacters: Self.urlPathSegmentAllowed) ?? self
    }

    /// Percent-encodes a URL query parameter value (RFC 3986 unreserved characters only).
    public var urlQueryValueEncoded: String {
        addingPercentEncoding(withAllowedCharacters: Self.urlQueryValueAllowed) ?? self
    }
}
