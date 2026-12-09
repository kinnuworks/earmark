// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// The slice of tUSD8 (Circle FiatTokenV2) the vault uses.
interface IERC3009Token {
    /// FiatToken v2.2 overload: the signature is checked with SignatureChecker, so ERC-1271 wallets work.
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes memory signature
    ) external;
    function transfer(address to, uint256 value) external returns (bool);
    function balanceOf(address who) external view returns (uint256);
}

interface IERC1271 {
    function isValidSignature(bytes32 hash, bytes memory signature) external view returns (bytes4);
}

/// @title RequestVault
/// @notice Per-request budgets for an AI app that sells answers.
/// A customer pays for one request with an EIP-3009 authorization whose nonce is the requestId.
/// The requestId commits to the allowed sellers, the price, the upstream cap and the expiry, so
/// the customer's signature fixes the spending policy. The agent key holds no funds: it signs
/// charges that pay listed sellers from that one request's budget, and each seller co-signs a
/// receipt for the response it delivered. Anyone can relay. Tokens only sit in open requests.
contract RequestVault {
    // ---------------------------------------------------------------- types

    enum Status {
        None,
        Open,
        Closed,
        Refunded
    }

    /// Why a charge was refused. charge() reverts with ChargeRefused(reason); tryCharge() emits Refused.
    enum Reason {
        NotOpen,
        Expired,
        Paused,
        SellerNotInSet,
        SellerInactive,
        OverListPrice,
        OverBudget,
        NonceUsed
    }

    struct Request {
        // slot 0
        address customer;
        uint96 price;
        // slot 1
        bytes32 sellerSetHash;
        // slot 2
        uint96 maxUpstream;
        uint96 spent;
        uint48 expiry; // unix seconds; charges allowed while block.timestamp <= expiry
        Status status;
    }

    struct Seller {
        uint96 price; // max price per call in effect (unless a pending increase has matured)
        uint96 pendingPrice; // queued increase
        uint48 pendingFromBlock; // block at which pendingPrice takes effect; 0 = none
        bool listed;
        bool active;
    }

    /// What the customer signs, through the requestId.
    struct OpenParams {
        address customer;
        bytes32 promptHash;
        address[] sellers; // strictly ascending, no zero address
        uint256 price; // tUSD8 units pulled from the customer
        uint256 maxUpstream; // most the agent may pay sellers for this request; <= price
        uint256 expiry; // unix seconds
        bytes32 salt;
    }

    /// The customer's EIP-3009 ReceiveWithAuthorization signature (to = this vault, nonce = requestId).
    struct PaymentAuth {
        uint256 validAfter;
        uint256 validBefore;
        bytes signature; // 65-byte r,s,v for an EOA, or anything an ERC-1271 wallet accepts
    }

    // ---------------------------------------------------------------- constants

    uint256 public constant MAX_SELLERS = 16;

    bytes32 public constant CHARGE_TYPEHASH =
        keccak256("Charge(bytes32 requestId,address seller,uint256 amount,bytes32 responseHash,uint256 chargeNonce)");
    bytes32 public constant RECEIPT_TYPEHASH =
        keccak256("Receipt(bytes32 requestId,uint256 amount,bytes32 responseHash,uint256 chargeNonce)");
    bytes32 public constant CLOSE_TYPEHASH = keccak256("Close(bytes32 requestId)");
    bytes32 public constant REFUND_TYPEHASH = keccak256("Refund(bytes32 requestId)");

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("RequestVault");
    bytes32 private constant VERSION_HASH = keccak256("2");
    // secp256k1n / 2: signatures with a higher s are malleable copies and are rejected.
    uint256 private constant HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;

    // ---------------------------------------------------------------- immutables

    IERC3009Token public immutable token;
    /// Blocks a seller price increase waits before it applies.
    uint256 public immutable priceDelayBlocks;
    uint256 private immutable cachedChainId;
    bytes32 private immutable cachedDomainSeparator;

    // ---------------------------------------------------------------- storage

    address public owner;
    address public pendingOwner;
    address public treasury;
    // agent, paused and the reentrancy lock share one slot (all read on every charge)
    address public agent;
    bool public paused;
    uint8 private locked = 1;

    /// Sum of (price - spent) over open requests. Equals the vault's tUSD8 balance unless someone
    /// sends tokens straight to the vault; skim() moves that excess to the treasury.
    uint256 public totalHeld;

    mapping(bytes32 => Request) private requests;
    mapping(address => Seller) private sellers;
    mapping(bytes32 => mapping(uint256 => bool)) public chargeNonceUsed;

    // ---------------------------------------------------------------- events

    event RequestOpened(
        bytes32 indexed requestId,
        address indexed customer,
        bytes32 promptHash,
        address[] sellers,
        bytes32 sellerSetHash,
        uint256 price,
        uint256 maxUpstream,
        uint256 expiry,
        bytes32 salt
    );
    event Charged(
        bytes32 indexed requestId, address indexed seller, uint256 amount, bytes32 responseHash, uint256 chargeNonce
    );
    event Refused(
        bytes32 indexed requestId, address indexed seller, uint256 amount, uint256 chargeNonce, Reason reason
    );
    event Closed(bytes32 indexed requestId, uint256 revenue, uint256 upstreamCost, uint256 margin);
    event Refunded(bytes32 indexed requestId, address indexed customer, uint256 amount, uint256 upstreamCost);

    event SellerListed(address indexed seller, uint256 maxPricePerCall);
    event SellerPriceSet(address indexed seller, uint256 maxPricePerCall);
    event SellerPriceIncreaseQueued(address indexed seller, uint256 maxPricePerCall, uint256 effectiveBlock);
    event SellerActiveSet(address indexed seller, bool active);
    event AgentRotated(address indexed previousAgent, address indexed newAgent);
    event TreasurySet(address indexed previousTreasury, address indexed newTreasury);
    event PausedSet(bool paused);
    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event Skimmed(address indexed treasury, uint256 amount);

    // ---------------------------------------------------------------- errors

    error NotOwner();
    error NotPendingOwner();
    error NotAuthorized();
    error ZeroAddress();
    error IsPaused();
    error Reentrancy();
    error RequestExists();
    error NotOpen();
    error BadPrice();
    error UpstreamOverPrice();
    error BadExpiry();
    error BadSellerSet();
    error SellerSetMismatch();
    error UnknownSeller();
    error ZeroAmount();
    error BadAgentSig();
    error BadSellerSig();
    error ChargeRefused(Reason reason);
    error TransferFailed();
    error LengthMismatch();

    // ---------------------------------------------------------------- modifiers

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier nonReentrant() {
        if (locked != 1) revert Reentrancy();
        locked = 2;
        _;
        locked = 1;
    }

    // ---------------------------------------------------------------- constructor

    constructor(
        IERC3009Token token_,
        address owner_,
        address agent_,
        address treasury_,
        uint256 priceDelayBlocks_,
        address[] memory initialSellers,
        uint256[] memory initialPrices
    ) {
        if (address(token_) == address(0) || owner_ == address(0) || treasury_ == address(0)) revert ZeroAddress();
        if (initialSellers.length != initialPrices.length) revert LengthMismatch();
        require(priceDelayBlocks_ > 0 && priceDelayBlocks_ < type(uint48).max, "delay");
        token = token_;
        owner = owner_;
        agent = agent_;
        treasury = treasury_;
        priceDelayBlocks = priceDelayBlocks_;
        cachedChainId = block.chainid;
        cachedDomainSeparator = _buildDomainSeparator();
        emit OwnershipTransferred(address(0), owner_);
        emit AgentRotated(address(0), agent_);
        emit TreasurySet(address(0), treasury_);
        for (uint256 i; i < initialSellers.length; ++i) {
            _setSeller(initialSellers[i], initialPrices[i]);
        }
    }

    // ================================================================ customer payment

    /// Pulls `price` from the customer with their EIP-3009 signature and opens the request.
    /// The token nonce is the requestId, so the signature fixes every field in OpenParams.
    function payAndOpen(OpenParams calldata p, PaymentAuth calldata auth)
        external
        nonReentrant
        returns (bytes32 requestId)
    {
        if (paused) revert IsPaused();
        if (p.customer == address(0)) revert ZeroAddress();
        if (p.price == 0 || p.price > type(uint96).max) revert BadPrice();
        if (p.maxUpstream > p.price) revert UpstreamOverPrice();
        if (p.expiry <= block.timestamp || p.expiry > type(uint48).max) revert BadExpiry();
        bytes32 setHash = _checkedSellerSetHash(p.sellers);

        requestId = _requestId(p.customer, p.promptHash, setHash, p.price, p.maxUpstream, p.expiry, p.salt);
        Request storage q = requests[requestId];
        if (q.status != Status.None) revert RequestExists();

        // effects
        q.customer = p.customer;
        q.price = uint96(p.price);
        q.sellerSetHash = setHash;
        q.maxUpstream = uint96(p.maxUpstream);
        q.expiry = uint48(p.expiry);
        q.status = Status.Open;
        totalHeld += p.price;
        emit RequestOpened(
            requestId, p.customer, p.promptHash, p.sellers, setHash, p.price, p.maxUpstream, p.expiry, p.salt
        );

        // interaction: the token checks the signature, the time window and the nonce, and
        // requires msg.sender == to, so nobody else can execute this authorization.
        token.receiveWithAuthorization(
            p.customer, address(this), p.price, auth.validAfter, auth.validBefore, requestId, auth.signature
        );
    }

    // ================================================================ charges

    /// Pays `seller` from the request's budget. Reverts with ChargeRefused(reason) on a policy violation.
    function charge(
        bytes32 requestId,
        address[] calldata sellerSet,
        address seller,
        uint256 amount,
        bytes32 responseHash,
        uint256 chargeNonce,
        bytes calldata agentSig,
        bytes calldata sellerSig
    ) external nonReentrant {
        _checkChargeSigs(requestId, seller, amount, responseHash, chargeNonce, agentSig, sellerSig);
        (bool ok, Reason why) = _policy(requestId, sellerSet, seller, amount, chargeNonce);
        if (!ok) revert ChargeRefused(why);
        _pay(requestId, seller, amount, responseHash, chargeNonce);
    }

    /// Same as charge(), but a policy violation is recorded on chain: it emits Refused, burns the
    /// charge nonce (one outcome per signed charge) and returns false. Bad signatures still revert.
    function tryCharge(
        bytes32 requestId,
        address[] calldata sellerSet,
        address seller,
        uint256 amount,
        bytes32 responseHash,
        uint256 chargeNonce,
        bytes calldata agentSig,
        bytes calldata sellerSig
    ) external nonReentrant returns (bool) {
        _checkChargeSigs(requestId, seller, amount, responseHash, chargeNonce, agentSig, sellerSig);
        (bool ok, Reason why) = _policy(requestId, sellerSet, seller, amount, chargeNonce);
        if (!ok) {
            if (why != Reason.NonceUsed) chargeNonceUsed[requestId][chargeNonce] = true;
            emit Refused(requestId, seller, amount, chargeNonce, why);
            return false;
        }
        _pay(requestId, seller, amount, responseHash, chargeNonce);
        return true;
    }

    // ================================================================ settlement

    /// Ends the request. The owner, or anyone holding an agent Close signature, sends what is left
    /// (price - spent) to the treasury as margin; so does the customer before expiry. After expiry
    /// anyone else may close it too, but then what is left goes back to the customer.
    function close(bytes32 requestId, bytes calldata agentSig) external nonReentrant {
        Request storage q = requests[requestId];
        if (q.status != Status.Open) revert NotOpen();
        if (msg.sender != owner && !_isValidSig(agent, closeDigest(requestId), agentSig)) {
            if (block.timestamp > q.expiry) return _refundRest(requestId, q);
            if (msg.sender != q.customer) revert NotAuthorized();
        }
        uint256 revenue = q.price;
        uint256 upstream = q.spent;
        uint256 margin = revenue - upstream;
        q.status = Status.Closed;
        totalHeld -= margin;
        emit Closed(requestId, revenue, upstream, margin);
        if (margin != 0) _transfer(treasury, margin);
    }

    /// The answer failed: returns what is left (price - spent) to the customer.
    /// Allowed for the owner or anyone holding an agent Refund signature, while the request is open.
    function refund(bytes32 requestId, bytes calldata agentSig) external nonReentrant {
        Request storage q = requests[requestId];
        if (q.status != Status.Open) revert NotOpen();
        if (msg.sender != owner && !_isValidSig(agent, refundDigest(requestId), agentSig)) revert NotAuthorized();
        _refundRest(requestId, q);
    }

    /// Sends tokens that arrived outside payAndOpen (plain transfers) to the treasury.
    function skim() external nonReentrant {
        uint256 bal = token.balanceOf(address(this));
        uint256 extra = bal > totalHeld ? bal - totalHeld : 0;
        if (extra != 0) {
            emit Skimmed(treasury, extra);
            _transfer(treasury, extra);
        }
    }

    // ================================================================ owner

    /// Lists a new seller (at once) or changes a price: decreases apply at once,
    /// increases wait priceDelayBlocks.
    function setSeller(address seller, uint256 maxPricePerCall) external onlyOwner {
        _setSeller(seller, maxPricePerCall);
    }

    function setSellerActive(address seller, bool active) external onlyOwner {
        Seller storage s = sellers[seller];
        if (!s.listed) revert UnknownSeller();
        s.active = active;
        emit SellerActiveSet(seller, active);
    }

    /// Rotates the agent key in one tx. Signatures from the old key stop working at once,
    /// including for requests already open. address(0) disables the agent.
    function setAgent(address newAgent) external onlyOwner {
        emit AgentRotated(agent, newAgent);
        agent = newAgent;
    }

    function setTreasury(address newTreasury) external onlyOwner {
        if (newTreasury == address(0)) revert ZeroAddress();
        emit TreasurySet(treasury, newTreasury);
        treasury = newTreasury;
    }

    /// Pausing stops new requests and all charges. close and refund still work so money can leave.
    function pause() external onlyOwner {
        paused = true;
        emit PausedSet(true);
    }

    function unpause() external onlyOwner {
        paused = false;
        emit PausedSet(false);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotPendingOwner();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    // ================================================================ views

    function getRequest(bytes32 requestId) external view returns (Request memory) {
        return requests[requestId];
    }

    /// What the agent can still spend on this request right now (0 if not open or expired).
    function remainingBudget(bytes32 requestId) external view returns (uint256) {
        Request storage q = requests[requestId];
        if (q.status != Status.Open || block.timestamp > q.expiry) return 0;
        return uint256(q.maxUpstream) - q.spent;
    }

    function getSeller(address seller) external view returns (Seller memory) {
        return sellers[seller];
    }

    /// The max price per call that applies to a charge in this block.
    function effectivePrice(address seller) external view returns (uint256) {
        return _effectivePrice(sellers[seller]);
    }

    function computeRequestId(OpenParams calldata p) external view returns (bytes32) {
        return _requestId(p.customer, p.promptHash, sellerSetHash(p.sellers), p.price, p.maxUpstream, p.expiry, p.salt);
    }

    function sellerSetHash(address[] calldata set) public pure returns (bytes32) {
        return keccak256(abi.encode(set));
    }

    function DOMAIN_SEPARATOR() public view returns (bytes32) {
        return block.chainid == cachedChainId ? cachedDomainSeparator : _buildDomainSeparator();
    }

    /// EIP-5267 domain description, so wallets and viem can build the typed data.
    function eip712Domain()
        external
        view
        returns (
            bytes1 fields,
            string memory name,
            string memory version,
            uint256 chainId,
            address verifyingContract,
            bytes32 salt,
            uint256[] memory extensions
        )
    {
        return (hex"0f", "RequestVault", "2", block.chainid, address(this), bytes32(0), new uint256[](0));
    }

    function chargeDigest(bytes32 requestId, address seller, uint256 amount, bytes32 responseHash, uint256 chargeNonce)
        public
        view
        returns (bytes32)
    {
        return
            _typedDigest(keccak256(abi.encode(CHARGE_TYPEHASH, requestId, seller, amount, responseHash, chargeNonce)));
    }

    function receiptDigest(bytes32 requestId, uint256 amount, bytes32 responseHash, uint256 chargeNonce)
        public
        view
        returns (bytes32)
    {
        return _typedDigest(keccak256(abi.encode(RECEIPT_TYPEHASH, requestId, amount, responseHash, chargeNonce)));
    }

    function closeDigest(bytes32 requestId) public view returns (bytes32) {
        return _typedDigest(keccak256(abi.encode(CLOSE_TYPEHASH, requestId)));
    }

    function refundDigest(bytes32 requestId) public view returns (bytes32) {
        return _typedDigest(keccak256(abi.encode(REFUND_TYPEHASH, requestId)));
    }

    // ================================================================ internal

    function _checkChargeSigs(
        bytes32 requestId,
        address seller,
        uint256 amount,
        bytes32 responseHash,
        uint256 chargeNonce,
        bytes calldata agentSig,
        bytes calldata sellerSig
    ) private view {
        if (amount == 0) revert ZeroAmount();
        if (!_isValidSig(agent, chargeDigest(requestId, seller, amount, responseHash, chargeNonce), agentSig)) {
            revert BadAgentSig();
        }
        if (!_isValidSig(seller, receiptDigest(requestId, amount, responseHash, chargeNonce), sellerSig)) {
            revert BadSellerSig();
        }
    }

    /// Policy checks in order. Reverts only if the caller passed the wrong seller set.
    function _policy(
        bytes32 requestId,
        address[] calldata sellerSet,
        address seller,
        uint256 amount,
        uint256 chargeNonce
    ) private view returns (bool, Reason) {
        if (paused) return (false, Reason.Paused);
        Request storage q = requests[requestId];
        if (q.status != Status.Open) return (false, Reason.NotOpen);
        if (block.timestamp > q.expiry) return (false, Reason.Expired);
        if (keccak256(abi.encode(sellerSet)) != q.sellerSetHash) revert SellerSetMismatch();
        if (chargeNonceUsed[requestId][chargeNonce]) return (false, Reason.NonceUsed);
        if (!_contains(sellerSet, seller)) return (false, Reason.SellerNotInSet);
        Seller storage s = sellers[seller];
        if (!s.active) return (false, Reason.SellerInactive);
        if (amount > _effectivePrice(s)) return (false, Reason.OverListPrice);
        if (uint256(q.spent) + amount > q.maxUpstream) return (false, Reason.OverBudget);
        return (true, Reason.NotOpen);
    }

    function _pay(bytes32 requestId, address seller, uint256 amount, bytes32 responseHash, uint256 chargeNonce)
        private
    {
        Request storage q = requests[requestId];
        chargeNonceUsed[requestId][chargeNonce] = true;
        q.spent += uint96(amount); // amount <= maxUpstream - spent, so it fits
        totalHeld -= amount;
        emit Charged(requestId, seller, amount, responseHash, chargeNonce);
        _transfer(seller, amount);
    }

    /// Sends price - spent back to the customer. Sellers already paid stay paid.
    function _refundRest(bytes32 requestId, Request storage q) private {
        uint256 upstream = q.spent;
        uint256 amount = uint256(q.price) - upstream;
        address customer = q.customer;
        q.status = Status.Refunded;
        totalHeld -= amount;
        emit Refunded(requestId, customer, amount, upstream);
        if (amount != 0) _transfer(customer, amount);
    }

    function _setSeller(address seller, uint256 newPrice) private {
        if (seller == address(0)) revert ZeroAddress();
        if (newPrice > type(uint96).max) revert BadPrice();
        Seller storage s = sellers[seller];
        if (!s.listed) {
            s.listed = true;
            s.active = true;
            s.price = uint96(newPrice);
            emit SellerListed(seller, newPrice);
            return;
        }
        uint256 current = _effectivePrice(s);
        if (newPrice <= current) {
            s.price = uint96(newPrice);
            s.pendingPrice = 0;
            s.pendingFromBlock = 0;
            emit SellerPriceSet(seller, newPrice);
        } else {
            uint256 from = block.number + priceDelayBlocks;
            s.price = uint96(current); // fold in a matured increase before queueing a new one
            s.pendingPrice = uint96(newPrice);
            s.pendingFromBlock = uint48(from);
            emit SellerPriceIncreaseQueued(seller, newPrice, from);
        }
    }

    function _effectivePrice(Seller storage s) private view returns (uint256) {
        uint256 from = s.pendingFromBlock;
        return (from != 0 && block.number >= from) ? s.pendingPrice : s.price;
    }

    function _checkedSellerSetHash(address[] calldata set) private pure returns (bytes32) {
        uint256 n = set.length;
        if (n == 0 || n > MAX_SELLERS || set[0] == address(0)) revert BadSellerSet();
        for (uint256 i = 1; i < n; ++i) {
            if (set[i] <= set[i - 1]) revert BadSellerSet(); // sorted, no duplicates
        }
        return keccak256(abi.encode(set));
    }

    function _contains(address[] calldata set, address who) private pure returns (bool) {
        for (uint256 i; i < set.length; ++i) {
            if (set[i] == who) return true;
        }
        return false;
    }

    function _requestId(
        address customer,
        bytes32 promptHash,
        bytes32 setHash,
        uint256 price,
        uint256 maxUpstream,
        uint256 expiry,
        bytes32 salt
    ) private view returns (bytes32) {
        return keccak256(
            abi.encode(address(this), block.chainid, customer, promptHash, setHash, price, maxUpstream, expiry, salt)
        );
    }

    function _transfer(address to, uint256 amount) private {
        (bool ok, bytes memory ret) = address(token).call(abi.encodeCall(IERC3009Token.transfer, (to, amount)));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }

    function _buildDomainSeparator() private view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this)));
    }

    function _typedDigest(bytes32 structHash) private view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), structHash));
    }

    /// EOA: 65-byte r,s,v with low s and v in {27, 28}. Contract: ERC-1271.
    function _isValidSig(address signer, bytes32 digest, bytes calldata sig) private view returns (bool) {
        if (signer == address(0)) return false;
        if (signer.code.length != 0) {
            (bool ok, bytes memory ret) = signer.staticcall(abi.encodeCall(IERC1271.isValidSignature, (digest, sig)));
            return ok && ret.length >= 32 && bytes4(abi.decode(ret, (bytes32))) == IERC1271.isValidSignature.selector;
        }
        if (sig.length != 65) return false;
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(sig.offset)
            s := calldataload(add(sig.offset, 32))
            v := byte(0, calldataload(add(sig.offset, 64)))
        }
        if (uint256(s) > HALF_N || (v != 27 && v != 28)) return false;
        address rec = ecrecover(digest, v, r, s);
        return rec != address(0) && rec == signer;
    }
}
