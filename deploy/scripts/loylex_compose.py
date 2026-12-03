import re
import sys
import time

from loylex_commands import SupervisorError, run_command


IMAGE_POLL_SECONDS = 15
PLACEHOLDER = "PLACEHOLDER_SET_BY_LEAD"
SERVICE_REPOSITORIES = {
    "bridge": "ghcr.io/chelokot/loylex-bridge",
    "agent-blue": "ghcr.io/chelokot/loylex-agent",
    "agent-green": "ghcr.io/chelokot/loylex-agent",
}
PROTECTED_REPOSITORIES = {
    "dreamdb-sync": "ghcr.io/chelokot/dreamdb",
    "dreamdb-search": "ghcr.io/chelokot/dreamdb",
}
AGENT_SERVICES = ("agent-blue", "agent-green")
GENERATION = "      LOYLEX_AGENT_GENERATION:"


def _service_lines(lines: list[str], service: str) -> range:
    """Locate the lines of one top-level Compose service, without touching other slots."""
    services_index = next((index for index, line in enumerate(lines) if line == "services:"), None)
    if services_index is None:
        raise SupervisorError("Compose file has no services section")

    service_header = f"  {service}:"
    service_indexes = [index for index in range(services_index + 1, len(lines)) if lines[index] == service_header]
    if len(service_indexes) != 1:
        raise SupervisorError(f"Expected exactly one Compose service: {service}")
    service_index = service_indexes[0]

    service_end = len(lines)
    for index in range(service_index + 1, len(lines)):
        if lines[index] and not lines[index].startswith("   "):
            service_end = index
            break
    return range(service_index + 1, service_end)


def _image_index(lines: list[str], service: str) -> int:
    repository = (SERVICE_REPOSITORIES | PROTECTED_REPOSITORIES)[service]
    expected_images: list[int] = []
    for index in _service_lines(lines, service):
        line = lines[index]
        if not line.startswith("    image:"):
            continue
        value = line[len("    image:"):].strip()
        if value == repository or value.startswith(f"{repository}:") or value.startswith(f"{repository}@"):
            expected_images.append(index)
    if len(expected_images) != 1:
        raise SupervisorError(f"Expected exactly one image for {service} using {repository}")
    return expected_images[0]


def _generation_index(lines: list[str], service: str) -> int:
    indexes = [index for index in _service_lines(lines, service) if lines[index].startswith(f"{GENERATION} ")]
    if len(indexes) != 1:
        raise SupervisorError(f"Expected exactly one LOYLEX_AGENT_GENERATION for {service}")
    return indexes[0]


def refuse_placeholders(content: str) -> None:
    lines = [str(number) for number, line in enumerate(content.splitlines(), 1) if PLACEHOLDER in line]
    if lines:
        raise SupervisorError(f"Compose file still has {PLACEHOLDER} on lines {', '.join(lines)}; set those values before deploying")


def compose_image(content: str, service: str) -> str:
    lines = content.splitlines()
    return lines[_image_index(lines, service)][len("    image:"):].strip()


def replace_compose_image_line(content: str, service: str, reference: str) -> str:
    lines = content.splitlines()
    lines[_image_index(lines, service)] = f"    image: {reference}"
    return "\n".join(lines) + "\n"


def agent_generation(content: str, service: str) -> int:
    lines = content.splitlines()
    return int(lines[_generation_index(lines, service)][len(GENERATION):].strip().strip('"'))


def with_agent_generation(content: str, service: str, generation: int) -> str:
    lines = content.splitlines()
    lines[_generation_index(lines, service)] = f'{GENERATION} "{generation}"'
    return "\n".join(lines) + "\n"


def next_agent_generation(content: str) -> int:
    """Roll time in milliseconds, and always above every generation the Compose file already holds."""
    return max(time.time_ns() // 1_000_000, *(agent_generation(content, service) + 1 for service in AGENT_SERVICES))


def carry_deployed_pins(deployed: str, declared: str) -> str:
    """Keep the images and agent generations the supervisor deployed when a deploy installs the Compose file of a new commit."""
    for service in SERVICE_REPOSITORIES:
        declared = replace_compose_image_line(declared, service, compose_image(deployed, service))
    for service in AGENT_SERVICES:
        declared = with_agent_generation(declared, service, agent_generation(deployed, service))
    return declared


def pinned_image(service: str, sha: str, wait_seconds: int) -> str:
    repository = SERVICE_REPOSITORIES[service]
    tag = f"{repository}:sha-{sha}"
    deadline = time.monotonic() + wait_seconds
    while True:
        try:
            run_command(["podman", "pull", "--quiet", tag])
            break
        except SupervisorError:
            if time.monotonic() >= deadline:
                raise
            time.sleep(IMAGE_POLL_SECONDS)
    digest = run_command(["podman", "image", "inspect", tag, "--format", "{{.Digest}}"])
    if not re.fullmatch(r"sha256:[a-f0-9]{64}", digest):
        raise SupervisorError(f"Invalid digest returned for {tag}")
    return f"{repository}@{digest}"


if __name__ == "__main__":
    content = sys.stdin.read()
    refuse_placeholders(content)
    for service in SERVICE_REPOSITORIES:
        content = replace_compose_image_line(content, service, pinned_image(service, sys.argv[1], 0))
    generation = next_agent_generation(content)
    for service in AGENT_SERVICES:
        content = with_agent_generation(content, service, generation)
    sys.stdout.write(content)
