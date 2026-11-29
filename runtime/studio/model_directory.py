"""Public display metadata from the authenticated device catalog. Never grants model access."""
import httpx


def display_entry(row):
    def label(value):
        return value.strip()[:300] if isinstance(value, str) else ''

    result = {'display_name': label(row.get('display_name')) or row['id']}
    if row.get('kind') in ('image', 'video'):
        result['governed'] = True
    aliases = row.get('aliases')
    if isinstance(aliases, list):
        result['aliases'] = list(dict.fromkeys(name for a in aliases[:500] if (name := label(a))))
    picker = row.get('picker')
    if isinstance(picker, dict):
        family = {key: label(picker.get(field)) for key, field in (
            ('id', 'family_id'), ('name', 'family_name'), ('variant', 'variant_label'))}
        if all(family.values()):
            family['description'] = label(picker.get('variant_description'))
            family['recommended'] = picker.get('recommended') is True
            result['family'] = family
    return result


async def image_directory(remote, origin, service):
    allowed = set(service['models'])
    try:
        response = await remote.get(origin + '/v1/models', params={'kind': 'image'},
                                    headers={'Authorization': 'Bearer ' + service['api_key']},
                                    follow_redirects=False)
        if response.status_code in (404, 405):
            return {}  # Older deployments only publish the account's string list.
        response.raise_for_status()
        rows = response.json()['data']
        if not isinstance(rows, list):
            return None
        return {row['id']: display_entry(row) for row in rows if isinstance(row, dict)
                and isinstance(row.get('id'), str) and row['id'] in allowed and row.get('kind', 'image') == 'image'}
    except (httpx.HTTPError, KeyError, ValueError, TypeError):
        return None
