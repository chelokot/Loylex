import http.client
from urllib.parse import urlsplit


class HttpError(Exception):
    pass


def request(
    origin: str,
    path: str,
    method: str,
    body: bytes | None,
    headers: dict[str, str],
    limit: int,
) -> tuple[int, bytes]:
    url = urlsplit(origin)
    connection_type = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
    connection = connection_type(url.netloc, timeout=60)
    try:
        connection.request(method, path, body, headers)
        response = connection.getresponse()
        data = response.read(limit + 1)
    except (OSError, http.client.HTTPException) as error:
        raise HttpError(f"{url.hostname} unreachable: {type(error).__name__}") from None
    finally:
        connection.close()
    if len(data) > limit:
        raise HttpError(f"{url.hostname} response exceeds {limit} bytes")
    return response.status, data
