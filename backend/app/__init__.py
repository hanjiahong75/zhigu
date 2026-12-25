"""Initialize the backend before importing services that use curl_cffi."""
import os


def _configure_curl_ca_bundle():
    # On Windows libcurl can fail with error 77 on a non-ASCII virtualenv path.
    # Use the very same certifi file relative to the backend working directory.
    if os.name != "nt" or any(os.getenv(k) for k in ("CURL_CA_BUNDLE", "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE")):
        return
    import certifi

    bundle = certifi.where()
    if bundle.isascii():
        return
    try:
        relative = os.path.relpath(bundle)
    except ValueError:  # The environment is on another drive.
        return
    if relative.isascii() and os.path.isfile(relative):
        os.environ["CURL_CA_BUNDLE"] = relative


_configure_curl_ca_bundle()
